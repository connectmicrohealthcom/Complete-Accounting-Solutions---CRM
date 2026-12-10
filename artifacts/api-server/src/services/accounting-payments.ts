import { and, eq, inArray, sql } from "drizzle-orm";
import {
  accountingCreditsTable, accountingPaymentsTable, accountsTable, db, journalEntriesTable, journalLinesTable,
  paymentApproversTable,
} from "@workspace/db";
import { type AccountingTransaction } from "./accounting";

export class PaymentError extends Error {
  constructor(message: string, readonly status = 409) { super(message); }
}

type Reader = typeof db | AccountingTransaction;

export async function canApprovePayment(reader: Reader, staffId: number, role: string | undefined) {
  if (role === "admin") return true;
  if (role !== "manager") return false;
  const [grant] = await reader.select().from(paymentApproversTable)
    .where(eq(paymentApproversTable.staffId, staffId)).for("share");
  return !!grant;
}

export type OpenPaymentBalance = {
  id: number;
  journalId: number;
  date: string;
  description: string;
  accountCode: "1100" | "2000";
  original: string;
  approved: string;
  credited: string;
  pending: string;
  remaining: string;
  available: string;
};

export async function openPaymentBalances(reader: Reader, lineId?: number | number[]) {
  if (Array.isArray(lineId) && lineId.length === 0) return [];
  const single = typeof lineId === "number";
  const sourceFilter = single ? sql`AND line.id = ${lineId}` : lineId
    ? sql`AND line.id IN (${sql.join(lineId.map((id) => sql`${id}`), sql`, `)})`
    : sql``;
  const result = await reader.execute<OpenPaymentBalance>(sql`
    WITH balances AS (
      SELECT line.id, entry.id AS "journalId", entry.entry_date::text AS date,
        COALESCE(line.description, entry.description) AS description, account.code AS "accountCode",
        CASE WHEN account.code = '1100' THEN line.debit - line.credit ELSE line.credit - line.debit END AS original,
        COALESCE(credit.amount, 0.00) AS credited, COALESCE(payment.approved, 0.00) - COALESCE(refunded.amount, 0.00) AS approved, COALESCE(payment.pending, 0.00) AS pending
      FROM journal_lines line
      JOIN journal_entries entry ON entry.id = line.journal_entry_id
      JOIN accounts account ON account.id = line.account_id
      LEFT JOIN LATERAL (
        SELECT SUM(amount) FILTER (WHERE status = 'approved') AS approved,
               SUM(amount) FILTER (WHERE status = 'pending') AS pending
        FROM cas_private.accounting_payments WHERE source_line_id = line.id
      ) payment ON true
      LEFT JOIN LATERAL (
        SELECT SUM(refund.amount) AS amount
        FROM cas_private.accounting_refunds refund
        JOIN cas_private.accounting_payments paid ON paid.id = refund.payment_id
        JOIN journal_entries posting ON posting.id = refund.journal_entry_id
        WHERE paid.source_line_id = line.id AND paid.status = 'approved' AND posting.status = 'posted'
      ) refunded ON true
      LEFT JOIN LATERAL (
        SELECT SUM(credit.amount) AS amount
        FROM cas_private.accounting_credits credit
        JOIN journal_entries posting ON posting.id = credit.journal_entry_id
        WHERE credit.source_line_id = line.id AND posting.status = 'posted'
      ) credit ON true
      WHERE entry.status = 'posted' AND entry.reversal_of_id IS NULL
        AND entry.reference_type IS DISTINCT FROM 'accounting_payment'
        AND entry.reference_type IS DISTINCT FROM 'accounting_payment_batch'
        AND account.is_active AND account.code IN ('1100', '2000')
        AND NOT EXISTS (SELECT 1 FROM payment_allocations a WHERE a.journal_line_id = line.id)
        ${sourceFilter}
    )
    SELECT *, original - approved - credited AS remaining, original - approved - credited - pending AS available
    FROM balances WHERE original > 0
      ${single ? sql`` : sql`AND original > approved + credited`}
    ORDER BY date, id
  `);
  return result.rows;
}

export async function lockPaymentSource(tx: AccountingTransaction, lineId: number) {
  const result = await tx.execute(sql`
    SELECT entry.id FROM journal_entries entry JOIN journal_lines line ON line.journal_entry_id = entry.id
    WHERE line.id = ${lineId} FOR UPDATE OF entry
  `);
  if (!result.rows.length) throw new PaymentError("The balance was not found.", 404);
}

export async function guardPaymentJournalReversal(tx: AccountingTransaction, journalId: number) {
  const [payment] = await tx.select({ id: accountingPaymentsTable.id }).from(accountingPaymentsTable)
    .innerJoin(journalLinesTable, eq(journalLinesTable.id, accountingPaymentsTable.sourceLineId))
    .where(and(
      eq(journalLinesTable.journalEntryId, journalId),
      inArray(accountingPaymentsTable.status, ["pending", "approved"]),
    )).limit(1);
  if (payment) throw new PaymentError("Resolve payments linked to this journal before reversing it.");
  const [credit] = await tx.select({ id: accountingCreditsTable.id }).from(accountingCreditsTable)
    .innerJoin(journalLinesTable, eq(journalLinesTable.id, accountingCreditsTable.sourceLineId))
    .innerJoin(journalEntriesTable, eq(journalEntriesTable.id, accountingCreditsTable.journalEntryId))
    .where(and(eq(journalLinesTable.journalEntryId, journalId), eq(journalEntriesTable.status, "posted"))).limit(1);
  if (credit) throw new PaymentError("Reverse credits linked to this journal before reversing it.");
}

export async function paymentFundsAccounts(reader: Reader) {
  return reader.select({ id: accountsTable.id, code: accountsTable.code, name: accountsTable.name })
    .from(accountsTable).where(and(eq(accountsTable.type, "asset"), eq(accountsTable.isActive, true), sql`(
      ${accountsTable.code} IN ('1000', '1010', '1020') OR EXISTS (
        SELECT 1 FROM accounting_bank_accounts bank WHERE bank.account_id = ${accountsTable.id}
          AND bank.is_active AND bank.currency = 'AED'
      )
    )`)).orderBy(accountsTable.code);
}

export async function rejectLegacyControlAllocation(reader: Reader, journalLineId: number) {
  const [line] = await reader.select({ code: accountsTable.code }).from(journalLinesTable)
    .innerJoin(accountsTable, eq(accountsTable.id, journalLinesTable.accountId))
    .where(eq(journalLinesTable.id, journalLineId));
  if (line?.code === "1100" || line?.code === "2000") {
    throw new PaymentError("Use the Payments tab to settle receivable or payable balances.");
  }
}

export async function lockPaymentSources(tx: AccountingTransaction, sourceIds: number[]) {
  await tx.execute(sql`
    SELECT entry.id FROM journal_entries entry
    WHERE EXISTS (
      SELECT 1 FROM journal_lines line
      WHERE line.journal_entry_id = entry.id AND line.id IN (${sql.join(sourceIds.map((id) => sql`${id}`), sql`, `)})
    )
    ORDER BY entry.id FOR UPDATE OF entry
  `);
}
