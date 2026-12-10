import { and, eq, gte, inArray, isNull, lte, sql } from "drizzle-orm";
import {
  accountsTable, accountingAuditLogTable, accountingPeriodsTable, db, journalEntriesTable, journalLinesTable, salesTable,
  expensesTable, taxCodesTable,
} from "@workspace/db";

export type AccountingTransaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

export const CLOSED_PERIOD_MESSAGE = "Accounting period is closed";

// Concurrent postings can proceed together. Closing takes the exclusive lock
// until validation, period status and the audit record commit together.
export async function lockPeriodClosing(tx: AccountingTransaction) {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(1128354560, 1)`);
}

export async function assertOpenPeriod(tx: AccountingTransaction, date: string) {
  await tx.execute(sql`SELECT pg_advisory_xact_lock_shared(1128354560, 1)`);
  const [closed] = await tx.select({ id: accountingPeriodsTable.id })
    .from(accountingPeriodsTable)
    .where(and(
      lte(accountingPeriodsTable.startDate, date),
      gte(accountingPeriodsTable.endDate, date),
      eq(accountingPeriodsTable.status, "closed"),
    )).limit(1);
  if (closed) throw new Error("ACCOUNTING_PERIOD_CLOSED");
}

export function parseLedgerAmount(input: unknown) {
  const value = input ?? "0";
  const match = (typeof value === "string" || typeof value === "number")
    ? /^(\d{1,16})(?:\.(\d{1,2}))?$/.exec(String(value).trim())
    : null;
  if (!match) return null;
  const fraction = (match[2] ?? "").padEnd(2, "0");
  return { decimal: `${match[1]}.${fraction}`, minorUnits: BigInt(match[1] + fraction) };
}

export const DEFAULT_ACCOUNTS = [
  ["1000","Cash","asset"],["1010","Card Clearing","asset"],["1020","Bank","asset"],["1100","Accounts Receivable","asset"],
  ["1200","Inventory","asset"],["2000","Accounts Payable","liability"],["2100","VAT Output","liability"],["2110","VAT Input","asset"],
  ["2200","Gift Card Liability","liability"],["2300","Client Wallet Liability","liability"],["2400","Customer Advances","liability"],
  ["2410","Packages Payable","liability"],["2420","Memberships Payable","liability"],
  ["2500","Staff Tips Payable","liability"],["2510","Staff Commissions Payable","liability"],
  ["3000","Owner Equity","equity"],["3100","Retained Earnings","equity"],["4000","Sales Revenue","revenue"],
  ["4100","Other Revenue","revenue"],["5000","Cost of Goods Sold","expense"],["6000","Operating Expense","expense"],
  ["6100","Staff Wages","expense"],["6110","Staff Commission Expense","expense"],["6200","Loyalty Redemption Expense","expense"],
] as const;

export async function ensureDefaultAccounts(tx: any) {
  for (const [code, name, type] of DEFAULT_ACCOUNTS) {
    const existing = await tx.select({ id: accountsTable.id }).from(accountsTable).where(eq(accountsTable.code, code)).limit(1);
    if (!existing[0]) await tx.insert(accountsTable).values({ code, name, type, isSystem: true }).onConflictDoNothing();
  }
  const vat = await tx.select({ id: taxCodesTable.id }).from(taxCodesTable).where(eq(taxCodesTable.code, "VAT5")).limit(1);
  if (!vat[0]) {
    const [output] = await tx.select({ id: accountsTable.id }).from(accountsTable).where(eq(accountsTable.code, "2100")).limit(1);
    const [input] = await tx.select({ id: accountsTable.id }).from(accountsTable).where(eq(accountsTable.code, "2110")).limit(1);
    await tx.insert(taxCodesTable).values({ code: "VAT5", name: "UAE VAT 5%", rate: "5", outputAccountId: output.id, inputAccountId: input.id }).onConflictDoNothing();
  }
}

async function accountId(tx: any, code: string) {
  const [row] = await tx.select({ id: accountsTable.id }).from(accountsTable).where(eq(accountsTable.code, code)).limit(1);
  if (!row) throw new Error(`ACCOUNT_NOT_FOUND:${code}`);
  return row.id;
}

async function findOriginalPosting(tx: AccountingTransaction, referenceType: string, referenceId: number) {
  const [row] = await tx.select({ id: journalEntriesTable.id }).from(journalEntriesTable)
    .where(and(eq(journalEntriesTable.referenceType, referenceType), eq(journalEntriesTable.referenceId, referenceId), inArray(journalEntriesTable.status, ["posted", "reversed"]), isNull(journalEntriesTable.reversalOfId)))
    .orderBy(journalEntriesTable.id).limit(1);
  return row?.id ?? null;
}

export async function postSaleTx(tx: AccountingTransaction, saleId: number, actorId?: number | null) {
  const [sale] = await tx.select().from(salesTable).where(eq(salesTable.id, saleId)).for("update");
  if (!sale) throw new Error("SALE_NOT_FOUND");
  const existing = await findOriginalPosting(tx, "sale", saleId);
  if (existing !== null) return existing;
  const entryDate = sale.createdAt.toISOString().slice(0, 10);
  await assertOpenPeriod(tx, entryDate);
  await ensureDefaultAccounts(tx);
  const debitCode = sale.paymentMethod === "cash" ? "1000"
    : sale.paymentMethod === "bank_transfer" ? "1020"
    : sale.paymentMethod === "wallet" ? "2300"
    : sale.paymentMethod === "loyalty_points" ? "6200"
    : "1010";
  const debit = await accountId(tx, debitCode);
  const revenue = await accountId(tx, "4000");
  const [entry] = await tx.insert(journalEntriesTable).values({
    entryDate,
    description: `Sale #${sale.id}`,
    referenceType: "sale", referenceId: sale.id, source: "sale", createdBy: actorId ?? null,
  }).returning();
  await tx.insert(journalLinesTable).values([
    { journalEntryId: entry.id, accountId: debit, description: `Sale #${sale.id} receipt`, debit: String(sale.total), credit: "0" },
    { journalEntryId: entry.id, accountId: revenue, description: `Sale #${sale.id} revenue`, debit: "0", credit: String(sale.total) },
  ]);
  return entry.id;
}

export async function postExpenseTx(tx: AccountingTransaction, expenseId: number, actorId?: number | null) {
  const [expense] = await tx.select().from(expensesTable).where(eq(expensesTable.id, expenseId)).for("update");
  if (!expense) throw new Error("EXPENSE_NOT_FOUND");
  const existing = await findOriginalPosting(tx, "expense", expenseId);
  if (existing !== null) return existing;
  await assertOpenPeriod(tx, expense.date);
  await ensureDefaultAccounts(tx);
  const debit = await accountId(tx, "6000");
  const credit = expense.paymentMethod === "bank_transfer" ? await accountId(tx, "1020") : await accountId(tx, "1000");
  const [entry] = await tx.insert(journalEntriesTable).values({
    entryDate: expense.date,
    description: expense.description ?? `Expense #${expense.id}`,
    referenceType: "expense", referenceId: expense.id, source: "expense", createdBy: actorId ?? null,
  }).returning();
  await tx.insert(journalLinesTable).values([
    { journalEntryId: entry.id, accountId: debit, description: `Expense #${expense.id}`, debit: String(expense.amount), credit: "0" },
    { journalEntryId: entry.id, accountId: credit, description: `Expense #${expense.id} payment`, debit: "0", credit: String(expense.amount) },
  ]);
  return entry.id;
}

export async function audit(tx: AccountingTransaction, action: string, entityType: string, entityId: number | null, beforeData: unknown, afterData: unknown, actorId?: number) {
  await tx.insert(accountingAuditLogTable).values({
    action, entityType, entityId, beforeData: beforeData == null ? null : JSON.stringify(beforeData),
    afterData: afterData == null ? null : JSON.stringify(afterData), actorId: actorId ?? null,
  });
}

export function isCalendarDate(value: unknown): value is string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value) || value.startsWith("0000")) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}
