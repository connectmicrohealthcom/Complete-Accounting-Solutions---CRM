import { and, eq, inArray, isNull, ne, or } from "drizzle-orm";
import {
  accountingCardSettlementLinesTable as settlements, accountingCreditsTable as credits,
  accountingPaymentsTable as payments, accountingPrepaidBalancesTable as balances, accountingPrepaidMovementsTable as movements,
  accountsTable, appointmentsTable as appointments, bankTransactionsTable as bank, counterpartiesTable, paymentAllocationsTable,
  journalEntriesTable as journals, journalLinesTable as lines,
  organizationBookingLedgerTable as archive, salesTable, type Appointment,
} from "@workspace/db";
import { parseLedgerAmount } from "../../artifacts/api-server/src/services/accounting";
import type { PlatformTransaction } from "../../artifacts/api-server/src/services/platform-scope";

export type Snapshot = Omit<typeof archive.$inferInsert, "id" | "organizationId" | "bookingId">;
export type EvidenceReason = "payment_details_invalid" | "journal_missing" | "journal_unbalanced" | "journal_amount_mismatch" |
  "shared_accounting" | "mixed_payment_sources";
type Evidence = { entries: Snapshot[] } | { reason: EvidenceReason };
type Journal = typeof journals.$inferSelect;

function sum(lines: Snapshot["lines"], side: "debit" | "credit") {
  return lines.reduce((total, line) => total + parseLedgerAmount(line[side])!.minorUnits, 0n);
}

export async function bookingLedgerEvidence(tx: PlatformTransaction, appointment: Appointment): Promise<Evidence> {
  const sales = await tx.select().from(salesTable).where(eq(salesTable.appointmentId, appointment.id)).for("share");
  const deposits = await tx.select().from(balances).where(and(eq(balances.kind, "deposit"), eq(balances.operationalSaleId, appointment.id))).for("share");
  if (sales.length > 1 || deposits.length > 1 || (sales.length && deposits.length)) return { reason: "mixed_payment_sources" };
  if (appointment.bookingSource === "online" && (appointment.paymentStatus !== "unpaid" || appointment.paymentProvider || appointment.paymentReference)) {
    if (!appointment.paymentReference || !["mock", "stripe"].includes(appointment.paymentProvider ?? "")) {
      return { reason: "payment_details_invalid" };
    }
    const [duplicate] = await tx.select({ id: appointments.id }).from(appointments).where(and(
      eq(appointments.paymentProvider, appointment.paymentProvider!),
      eq(appointments.paymentReference, appointment.paymentReference), ne(appointments.id, appointment.id),
    )).limit(1);
    if (duplicate) return { reason: "payment_details_invalid" };
  }
  if (appointment.bookingSource === "staff" && (appointment.paymentProvider || appointment.paymentReference || appointment.publicToken)) {
    return { reason: "payment_details_invalid" };
  }
  const [sale] = sales;
  const [deposit] = deposits;
  if (!sale && !deposit) {
    return appointment.paymentStatus === "paid" ? { reason: "journal_missing" } : { entries: [] };
  }
  if ((sale && (sale.clientId !== appointment.clientId || !["cash", "card", "bank_transfer"].includes(sale.paymentMethod) ||
      (appointment.bookingSource === "online" && appointment.paymentStatus !== "unpaid"))) ||
      (deposit && (appointment.bookingSource !== "online" || appointment.paymentStatus !== "paid"))) {
    return { reason: "shared_accounting" };
  }

  if (deposit) {
    const [customer] = await tx.select({ id: counterpartiesTable.id }).from(counterpartiesTable)
      .where(and(eq(counterpartiesTable.id, deposit.counterpartyId ?? 0),
        eq(counterpartiesTable.type, "customer"), eq(counterpartiesTable.clientId, appointment.clientId))).for("share");
    if (!customer) return { reason: "shared_accounting" };
  }

  const [root, ...extra] = await tx.select().from(journals).where(and(isNull(journals.reversalOfId),
    sale ? and(eq(journals.referenceType, "sale"), eq(journals.referenceId, sale.id), eq(journals.source, "sale"))
      : and(eq(journals.id, deposit.journalEntryId), eq(journals.referenceType, "accounting_prepaid_balance"),
        eq(journals.referenceId, appointment.id), eq(journals.source, "prepaid")),
  )).for("share");
  if (!root || extra.length) return { reason: "journal_missing" };
  if ((appointment.paymentStatus === "paid" && root.status !== "posted") || (sale?.voidedAt && root.status !== "reversed")) return { reason: "journal_amount_mismatch" };

  const changes = deposit ? await tx.select().from(movements).where(eq(movements.balanceId, deposit.id)).for("share") : [];
  if (changes.some(({ movement }) => movement !== "refund" && movement !== "expiry")) return { reason: "shared_accounting" };
  const changeIds = changes.map((row) => row.journalEntryId);
  const changeJournals = changeIds.length ? await tx.select().from(journals).where(inArray(journals.id, changeIds)).for("share") : [];
  if (changeJournals.length !== changes.length || changeJournals.some((change) =>
    change.referenceType !== "accounting_prepaid_movement" || change.referenceId !== deposit.id || change.reversalOfId !== null)) {
    return { reason: "journal_missing" };
  }

  const baseJournals = [root, ...changeJournals];
  const reversals = await tx.select().from(journals).where(inArray(journals.reversalOfId, baseJournals.map((row) => row.id))).for("share");
  if (reversals.length && (await tx.select({ id: journals.id }).from(journals)
    .where(inArray(journals.reversalOfId, reversals.map((row) => row.id))).limit(1)).length) return { reason: "shared_accounting" };
  if (baseJournals.some((row) => {
    const related = reversals.filter((reversal) => reversal.reversalOfId === row.id);
    return row.status === "draft" || related.length !== (row.status === "reversed" ? 1 : 0) ||
      related.some((reversal) => reversal.status !== "posted");
  })) return { reason: "journal_missing" };

  const allJournals = [...baseJournals, ...reversals];
  const journalIds = allJournals.map((row) => row.id);
  const ledger = await tx.select({
    id: lines.id, journalId: lines.journalEntryId,
    accountId: accountsTable.id, accountCode: accountsTable.code, accountName: accountsTable.name, debit: lines.debit, credit: lines.credit, taxCode: lines.taxCode,
  }).from(lines).innerJoin(accountsTable, eq(accountsTable.id, lines.accountId))
    .where(inArray(lines.journalEntryId, journalIds)).orderBy(lines.id).for("share");
  const lineIds = ledger.map((row) => row.id);
  const linked = await tx.select({ id: lines.id }).from(lines).where(and(inArray(lines.id, lineIds), or(
    inArray(lines.id, tx.select({ id: bank.matchedJournalLineId }).from(bank)),
    inArray(lines.id, tx.select({ id: settlements.receiptLineId }).from(settlements)),
    inArray(lines.id, tx.select({ id: credits.sourceLineId }).from(credits)),
    inArray(lines.id, tx.select({ id: payments.sourceLineId }).from(payments)),
    inArray(lines.id, tx.select({ id: paymentAllocationsTable.journalLineId }).from(paymentAllocationsTable)),
  ))).limit(1);
  if (linked.length) return { reason: "shared_accounting" };

  function snapshot(row: Journal): Snapshot {
    const change = changes.find((change) => change.journalEntryId === row.id);
    const kind = row.reversalOfId !== null ? "reversal" : row.id === root.id ? (sale ? "sale" : "deposit")
      : change?.movement === "refund" ? "deposit_refund" : "deposit_expiry";
    return {
      sourceJournalId: row.id, reversesSourceJournalId: row.reversalOfId, entryDate: row.entryDate,
      kind, status: row.status === "reversed" ? "reversed" : "posted",
      lines: ledger.filter((line) => line.journalId === row.id).map(({ id, journalId, accountId, ...line }) => line),
    };
  }
  const entries = allJournals.map(snapshot);
  if (entries.some((entry) => entry.lines.length < 2 || entry.lines.some(({ debit, credit }) =>
    !parseLedgerAmount(debit) || !parseLedgerAmount(credit) || (Number(debit) > 0) === (Number(credit) > 0)) ||
    sum(entry.lines, "debit") <= 0n || sum(entry.lines, "debit") !== sum(entry.lines, "credit"))) {
    return { reason: "journal_unbalanced" };
  }
  const expected = parseLedgerAmount(sale ? sale.total : deposit.originalAmount)?.minorUnits;
  const amount = parseLedgerAmount(appointment.totalPrice)?.minorUnits;
  const fundCode = sale ? { cash: "1000", card: "1010", bank_transfer: "1020" }[sale.paymentMethod as "cash" | "card" | "bank_transfer"] : "1010";
  const liability = ledger.filter((line) => line.accountId === deposit?.liabilityAccountId);
  if (deposit && (changeJournals.filter((row) => row.status === "posted")
    .reduce((total, row) => total + sum(liability.filter((line) => line.journalId === row.id), "debit"), 0n) > (expected ?? 0n) ||
    sum(liability.filter((line) => line.journalId === root.id), "credit") !== expected ||
    changes.some((change) => parseLedgerAmount(change.amount)?.minorUnits !==
      sum(liability.filter((line) => line.journalId === change.journalEntryId), "debit")))) {
    return { reason: "journal_amount_mismatch" };
  }
  if (expected === undefined || expected !== sum(entries[0].lines, "debit") ||
      expected !== sum(entries[0].lines.filter((line) => line.accountCode === fundCode), "debit") ||
      (appointment.paymentStatus === "paid" && expected !== amount) ||
      changes.some((change) => parseLedgerAmount(change.amount)?.minorUnits !== sum(entries.find((entry) => entry.sourceJournalId === change.journalEntryId)!.lines, "debit"))) {
    return { reason: "journal_amount_mismatch" };
  }
  for (const reversal of entries.filter((entry) => entry.kind === "reversal")) {
    const original = entries.find((entry) => entry.sourceJournalId === reversal.reversesSourceJournalId)!;
    const keys = original.lines.map(({ accountCode, debit, credit, taxCode }) => JSON.stringify([accountCode, credit, debit, taxCode])).sort();
    const actual = reversal.lines.map(({ accountCode, debit, credit, taxCode }) => JSON.stringify([accountCode, debit, credit, taxCode])).sort();
    if (JSON.stringify(keys) !== JSON.stringify(actual)) return { reason: "journal_amount_mismatch" };
  }
  return { entries };
}
