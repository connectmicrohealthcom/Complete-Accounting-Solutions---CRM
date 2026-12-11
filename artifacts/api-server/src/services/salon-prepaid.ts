import { and, desc, eq, gt, inArray, sql } from "drizzle-orm";
import {
  accountingPrepaidBalancesTable as balances, accountingPrepaidMovementsTable as movements, accountsTable,
  db, type CheckoutGiftDebit, clientsTable, giftCardsTable, walletTransactionsTable, clientPackagesTable, clientPackageUsageTable, clientMembershipsTable, clientMembershipUsageTable, journalEntriesTable as journals, journalLinesTable as lines,
} from "@workspace/db";
import { assertOpenPeriod, audit, CLOSED_PERIOD_MESSAGE, ensureDefaultAccounts, parseLedgerAmount, type AccountingTransaction } from "./accounting";
import { PaymentError } from "./accounting-payments";
import { formatMoney } from "./document-vat";
import { randomUUID } from "node:crypto";
import type { Response } from "express";

type Kind = "package" | "membership" | "gift_card";
type Limit = { serviceId: number; quantity: number };
type Item = typeof balances.$inferSelect;

export function salonPrepaidEnabled() {
  return process.env.NODE_ENV === "test" ||
    (process.env.NODE_ENV === "development" && process.env.ACCOUNTING_SALON_PREPAID_TEST_MODE === "true");
}

export function salonDate(date = new Date()) {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Dubai" }).format(date);
}

export class SalonPrepaidError extends Error {
  constructor(message: string, readonly status = 409) { super(message); }
}

export function sendSalonPrepaidError(error: unknown, res: Response) {
  if (error instanceof SalonPrepaidError) { res.status(error.status).json({ error: error.message }); return; }
  if (error instanceof Error && error.message === "ACCOUNTING_PERIOD_CLOSED") {
    res.status(409).json({ error: CLOSED_PERIOD_MESSAGE }); return;
  }
  throw error;
}

async function account(tx: AccountingTransaction, code: string, type: "asset" | "liability" | "revenue") {
  const [row] = await tx.select({ id: accountsTable.id }).from(accountsTable)
    .where(and(eq(accountsTable.code, code), eq(accountsTable.type, type), eq(accountsTable.isActive, true)));
  if (!row) throw new SalonPrepaidError(`Accounting account ${code} is unavailable.`);
  return row.id;
}

export async function postSalonPrepaidReceipt(tx: AccountingTransaction, input: {
  kind: Kind; saleId: number; customerName: string; amount: string; method: string;
  date: string; expiryDate: string | null; limits: Limit[]; actor?: number;
}) {
  if (!salonPrepaidEnabled()) return;
  const amount = parseLedgerAmount(input.amount);
  if (!amount || amount.minorUnits < 0n) throw new SalonPrepaidError("Invalid prepaid receipt amount.");
  if (amount.minorUnits === 0n) return;
  const fundCodes = { cash: "1000", bank_transfer: "1020", card: "1010" } as const;
  const funds = fundCodes[input.method as keyof typeof fundCodes];
  if (!funds) throw new SalonPrepaidError("Choose cash, bank transfer, or card for a prepaid purchase.", 400);
  await assertOpenPeriod(tx, input.date);
  await ensureDefaultAccounts(tx);
  const fundId = await account(tx, funds, "asset");
  const liabilityAccountId = await account(tx, input.kind === "package" ? "2410" : input.kind === "membership" ? "2420" : "2200", "liability");
  const description = `Prepaid ${input.kind} #${input.saleId}`;
  const [journal] = await tx.insert(journals).values({
    description, entryDate: input.date, source: "salon_prepaid", referenceType: "salon_prepaid_receipt", createdBy: input.actor,
  }).returning({ id: journals.id });
  await tx.insert(lines).values([
    { journalEntryId: journal.id, accountId: fundId, debit: amount.decimal },
    { journalEntryId: journal.id, accountId: liabilityAccountId, credit: amount.decimal },
  ]);
  const [posted] = await tx.insert(balances).values({
    kind: input.kind, operationalSaleId: input.saleId, reference: `SALON-${input.kind.toUpperCase()}-${input.saleId}`,
    customerName: input.customerName, originalAmount: amount.decimal, liabilityAccountId, journalEntryId: journal.id,
    serviceLimits: input.limits, expiryDate: input.expiryDate,
  }).returning();
  await audit(tx, "post", "accounting_prepaid_balance", posted.id, null, posted, input.actor);
}

export async function lockSalonBalance(tx: AccountingTransaction, kind: Kind, saleId: number) {
  if (!salonPrepaidEnabled()) return;
  const [row] = await tx.select({ item: balances, postedOn: journals.entryDate, status: journals.status })
    .from(balances).innerJoin(journals, eq(journals.id, balances.journalEntryId))
    .where(and(eq(balances.kind, kind), eq(balances.operationalSaleId, saleId))).for("update", { of: journals });
  if (!row) return;
  if (row.status !== "posted") throw new SalonPrepaidError("The prepaid receipt is no longer posted.");
  const [terminal] = await tx.select({ id: movements.id }).from(movements)
    .innerJoin(journals, eq(journals.id, movements.journalEntryId))
    .where(and(eq(movements.balanceId, row.item.id), eq(journals.status, "posted"), sql`${movements.movement} in ('refund', 'expiry')`))
    .limit(1);
  if (terminal) throw new SalonPrepaidError("This prepaid purchase has been closed.");
  if (row.postedOn > salonDate()) throw new SalonPrepaidError("This prepaid purchase has not started.");
  return row.item;
}

export async function postSalonPrepaidUse(tx: AccountingTransaction, item: Item | undefined, usageCount: number, usageId: number, actor?: number) {
  if (!item) return;
  const total = item.serviceLimits?.reduce((sum, service) => sum + service.quantity, 0) ?? 0;
  if (total <= 0 || usageCount < 1 || usageCount > total) throw new SalonPrepaidError("There are no prepaid units left.");
  const date = salonDate();
  await assertOpenPeriod(tx, date);
  const principal = parseLedgerAmount(item.originalAmount)!.minorUnits;
  const value = principal * BigInt(usageCount) / BigInt(total) - principal * BigInt(usageCount - 1) / BigInt(total);
  if (value === 0n) return;
  const revenueId = await account(tx, "4000", "revenue");
  const [entry] = await tx.insert(journals).values({
    entryDate: date, description: `Prepaid service used · ${item.reference}`, source: "salon_prepaid",
    referenceType: item.kind === "package" ? "salon_package_use" : "salon_membership_use", referenceId: usageId, createdBy: actor,
  }).returning({ id: journals.id });
  const amount = formatMoney(value);
  await tx.insert(lines).values([
    { journalEntryId: entry.id, accountId: item.liabilityAccountId, debit: amount },
    { journalEntryId: entry.id, accountId: revenueId, credit: amount },
  ]);
  const [movement] = await tx.insert(movements).values({
    journalEntryId: entry.id, balanceId: item.id, movement: "use", amount, requestKey: randomUUID(),
  }).returning();
  await audit(tx, "use", "accounting_prepaid_movement", movement.id, null, movement, actor);
}

export async function restoreSalonServiceUse(tx: AccountingTransaction, journal: typeof journals.$inferSelect, actor: number) {
  if (!salonPrepaidEnabled()) throw new PaymentError("Salon service corrections are unavailable.", 404);
  const isPackage = journal.referenceType === "salon_package_use";
  const kind = isPackage ? "package" : "membership";
  const [linked] = await tx.select({ saleId: balances.operationalSaleId }).from(movements)
    .innerJoin(balances, eq(balances.id, movements.balanceId))
    .where(and(eq(movements.journalEntryId, journal.id), eq(movements.movement, "use"), eq(balances.kind, kind)));
  if (linked?.saleId == null || journal.referenceId === null) throw new PaymentError("The original salon use is missing.");
  const purchaseTable = isPackage ? clientPackagesTable : clientMembershipsTable;
  const [purchase] = await tx.select({ id: purchaseTable.id }).from(purchaseTable)
    .where(eq(purchaseTable.id, linked.saleId)).for("update");
  if (!purchase) throw new PaymentError("The linked salon purchase is missing.");
  try {
    if (!await lockSalonBalance(tx, kind, purchase.id)) throw new PaymentError("The original prepaid balance is missing.");
  } catch (error) {
    if (error instanceof SalonPrepaidError) throw new PaymentError(error.message, error.status);
    throw error;
  }

  const usageTable = isPackage ? clientPackageUsageTable : clientMembershipUsageTable;
  const purchaseColumn = isPackage ? clientPackageUsageTable.clientPackageId : clientMembershipUsageTable.clientMembershipId;
  const [latest] = await tx.select().from(usageTable).where(eq(purchaseColumn, purchase.id)).orderBy(desc(usageTable.id)).limit(1);
  if (latest?.id !== journal.referenceId) throw new PaymentError("Reverse the most recent salon service use first.");
  await tx.delete(usageTable).where(eq(usageTable.id, latest.id));
  await audit(tx, "reverse", isPackage ? "salon_package_use" : "salon_membership_use", latest.id, latest, { journalId: journal.id }, actor);
}

export type WalletAllocation = {
  legacy: bigint;
  entries: Array<{ item: Item; amount: bigint }>;
  giftDebits: CheckoutGiftDebit[];
};

export async function allocateGiftWallet(tx: AccountingTransaction, clientId: number, wallet: bigint, spend: bigint, cardId?: number): Promise<WalletAllocation> {
  const empty: WalletAllocation = { legacy: spend, entries: [], giftDebits: [] };
  if (!salonPrepaidEnabled() || spend === 0n) return empty;
  const date = salonDate();
  const all = await tx.select().from(giftCardsTable).where(eq(giftCardsTable.clientId, clientId)).orderBy(giftCardsTable.id).for("update");
  const active = all.filter((card) => card.status === "active" && (card.expiryDate === null || card.expiryDate >= date));
  const trackedFace = all.reduce((sum, card) => sum + (parseLedgerAmount(card.remainingBalance)?.minorUnits ?? 0n), 0n);
  const availableLegacy = wallet > trackedFace ? wallet - trackedFace : 0n;
  const result: WalletAllocation = { legacy: 0n, entries: [], giftDebits: [] };
  let unallocated = spend;
  if (cardId !== undefined && !active.some((card) => card.id === cardId)) {
    throw new SalonPrepaidError("Gift card not found or inactive.");
  }
  for (const card of active) {
    if (cardId !== undefined && cardId !== card.id) continue;
    const left = parseLedgerAmount(card.remainingBalance)!.minorUnits;
    if (left <= 0n) continue;
    if (cardId !== undefined && left < spend) throw new SalonPrepaidError("Insufficient gift card balance.", 400);
    const used = unallocated <= left ? unallocated : left;
    const item = await lockSalonBalance(tx, "gift_card", card.id);
    if (item) {
      const face = parseLedgerAmount(card.creditAmount)!.minorUnits;
      const received = parseLedgerAmount(item.originalAmount)!.minorUnits;
      const usedBefore = face - left;
      result.entries.push({ item, amount: received * (usedBefore + used) / face - received * usedBefore / face });
    } else {
      result.legacy += used;
    }
    const faceAfter = formatMoney(left - used);
    result.giftDebits.push({ cardId: card.id, faceBefore: formatMoney(left), faceAfter });
    await tx.update(giftCardsTable).set({ remainingBalance: faceAfter }).where(eq(giftCardsTable.id, card.id));
    unallocated -= used;
    if (unallocated === 0n) break;
  }
  if (unallocated > availableLegacy || (cardId !== undefined && unallocated > 0n)) {
    throw new SalonPrepaidError("Insufficient unexpired wallet balance.", 400);
  }
  result.legacy += unallocated;
  return result;
}

export async function saveWalletMovements(tx: AccountingTransaction, journalId: number, allocation: WalletAllocation, actor?: number) {
  for (const { item, amount } of allocation.entries) {
    const [row] = await tx.insert(movements).values({
      requestKey: randomUUID(), balanceId: item.id, movement: "use", amount: formatMoney(amount), journalEntryId: journalId,
    }).returning();
    await audit(tx, "use", "accounting_prepaid_movement", row.id, null, row, actor);
  }
}

export async function postStandaloneWalletUse(
  tx: AccountingTransaction, allocation: WalletAllocation, actor?: number, directDebitId?: number,
) {
  if (!allocation.entries.length) return;
  const date = salonDate();
  await assertOpenPeriod(tx, date);
  const [journal] = await tx.insert(journals).values({
    entryDate: date, description: "Gift-card wallet credit used", source: "salon_prepaid",
    referenceType: directDebitId === undefined ? "salon_prepaid_use" : "salon_gift_card_use", referenceId: directDebitId, createdBy: actor,
  }).returning();
  const total = allocation.entries.reduce((sum, item) => sum + item.amount, 0n);
  const revenue = await account(tx, "4000", "revenue");
  await tx.insert(lines).values([
    ...allocation.entries.map((entry) => ({ journalEntryId: journal.id, accountId: entry.item.liabilityAccountId, debit: formatMoney(entry.amount) })),
    { journalEntryId: journal.id, accountId: revenue, credit: formatMoney(total) },
  ]);
  await saveWalletMovements(tx, journal.id, allocation, actor);
}

export async function restoreDirectGiftUse(tx: AccountingTransaction, journal: typeof journals.$inferSelect, actor: number) {
  if (!salonPrepaidEnabled()) throw new PaymentError("Gift-card corrections are unavailable.", 404);
  const [debit] = await tx.select().from(walletTransactionsTable).where(eq(walletTransactionsTable.id, journal.referenceId ?? 0));
  const [linked] = await tx.select({ movementId: movements.id, balanceId: balances.id, cardId: balances.operationalSaleId })
    .from(movements).innerJoin(balances, eq(balances.id, movements.balanceId))
    .where(and(eq(movements.journalEntryId, journal.id), eq(movements.movement, "use"), eq(balances.kind, "gift_card")));
  if (!debit || debit.type !== "debit" || debit.referenceType !== "gift_card" ||
      linked?.cardId == null || linked.cardId !== debit.referenceId) {
    throw new PaymentError("The original gift-card redemption is missing.");
  }
  const [client] = await tx.select().from(clientsTable).where(eq(clientsTable.id, debit.clientId)).for("update");
  const [card] = await tx.select().from(giftCardsTable).where(eq(giftCardsTable.id, linked.cardId)).for("update");
  if (!client || !card || card.clientId !== client.id || card.status !== "active") {
    throw new PaymentError("The gift card and wallet need review.");
  }
  try {
    if (!await lockSalonBalance(tx, "gift_card", card.id)) throw new PaymentError("The original gift-card balance is missing.");
  } catch (error) {
    if (error instanceof SalonPrepaidError) throw new PaymentError(error.message, error.status);
    throw error;
  }
  const [later] = await tx.select({ id: movements.id }).from(movements)
    .innerJoin(journals, eq(journals.id, movements.journalEntryId))
    .where(and(eq(movements.balanceId, linked.balanceId), eq(journals.status, "posted"), gt(movements.id, linked.movementId))).limit(1);
  if (later) throw new PaymentError("Reverse the most recent gift-card use first.");
  const restored = parseLedgerAmount(debit.amount)!.minorUnits;
  const face = parseLedgerAmount(card.remainingBalance)!.minorUnits + restored;
  if (face > parseLedgerAmount(card.creditAmount)!.minorUnits) throw new PaymentError("The gift card balance needs review.");
  const wallet = formatMoney(parseLedgerAmount(client.walletBalance)!.minorUnits + restored);
  await tx.update(giftCardsTable).set({ remainingBalance: formatMoney(face) }).where(eq(giftCardsTable.id, card.id));
  await tx.update(clientsTable).set({ walletBalance: wallet }).where(eq(clientsTable.id, client.id));
  const [credit] = await tx.insert(walletTransactionsTable).values({
    clientId: client.id, type: "credit", amount: debit.amount, balanceAfter: wallet,
    description: `Gift-card redemption reversal #${journal.id}`, referenceType: "wallet_reversal", referenceId: debit.id,
  }).returning();
  await audit(tx, "reverse", "salon_gift_card_use", debit.id, debit, credit, actor);
}

export async function postWalletSale(tx: AccountingTransaction, saleId: number, allocation: WalletAllocation, actor?: number) {
  const date = salonDate();
  await assertOpenPeriod(tx, date);
  const revenue = await account(tx, "4000", "revenue");
  const [journal] = await tx.insert(journals).values({
    entryDate: date, description: `Sale #${saleId} · Wallet`, referenceType: "sale",
    referenceId: saleId, source: "sale", createdBy: actor,
  }).returning();
  const value = allocation.entries.reduce((sum, entry) => sum + entry.amount, allocation.legacy);
  const posting: Array<typeof lines.$inferInsert> = [
    ...allocation.entries.map((entry) => ({ journalEntryId: journal.id, accountId: entry.item.liabilityAccountId, debit: formatMoney(entry.amount) })),
    { journalEntryId: journal.id, accountId: revenue, credit: formatMoney(value) },
  ];
  if (allocation.legacy > 0n) {
    posting.push({ journalEntryId: journal.id, accountId: await account(tx, "2300", "liability"), debit: formatMoney(allocation.legacy) });
  }
  await tx.insert(lines).values(posting);
  await saveWalletMovements(tx, journal.id, allocation, actor);
  return journal.id;
}

export async function salonPurchaseStatuses(kind: "package" | "membership", ids: number[]) {
  const result = new Map<number, "cancelled" | "expired">();
  if (!salonPrepaidEnabled() || ids.length === 0) return result;
  const rows = await db.select({
    saleId: balances.operationalSaleId,
    sourceStatus: journals.status,
    terminal: sql<"refund" | "expiry" | null>`(
      SELECT movement.movement FROM cas_private.accounting_prepaid_movements movement
      JOIN journal_entries posting ON posting.id = movement.journal_entry_id
      WHERE movement.balance_id = ${balances.id} AND posting.status = 'posted'
        AND movement.movement IN ('refund', 'expiry')
      ORDER BY movement.id DESC LIMIT 1
    )`,
  }).from(balances).innerJoin(journals, eq(journals.id, balances.journalEntryId))
    .where(and(eq(balances.kind, kind), inArray(balances.operationalSaleId, ids)));
  for (const row of rows) {
    if (row.saleId === null) continue;
    if (row.sourceStatus !== "posted" || row.terminal === "refund") result.set(row.saleId, "cancelled");
    else if (row.terminal === "expiry") result.set(row.saleId, "expired");
  }
  return result;
}
