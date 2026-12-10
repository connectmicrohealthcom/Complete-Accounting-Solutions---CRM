import { Router, type IRouter, type Response } from "express";
import { and, desc, eq, sql } from "drizzle-orm";
import {
  accountingPrepaidBalancesTable as balances, accountingPrepaidMovementsTable as movements,
  accountsTable, db, journalEntriesTable as journals, journalLinesTable as lines, prepaidKinds,
} from "@workspace/db";
import { assertOpenPeriod, audit, CLOSED_PERIOD_MESSAGE, ensureDefaultAccounts, isCalendarDate, parseLedgerAmount } from "../services/accounting";
import { requireAccountingAccess } from "../services/accounting-access";
import { PaymentError, paymentFundsAccounts } from "../services/accounting-payments";
import { formatMoney } from "../services/document-vat";

const router: IRouter = Router();
const path = "/accounting/prepaid-ledger";
const liabilityCodes = { deposit: "2400", gift_card: "2200", wallet: "2300", package: "2410", membership: "2420" } as const;
router.use(path, requireAccountingAccess("manage_prepaid_balances"));

function validId(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value > 0 && value <= 2147483647;
}

function label(value: unknown, limit: number) {
  if (typeof value !== "string") return "";
  const normalized = value.trim();
  return normalized.length <= limit ? normalized : "";
}

function handleError(error: unknown, res: Response) {
  if (error instanceof PaymentError) { res.status(error.status).json({ error: error.message }); return; }
  if (error instanceof Error && error.message === "ACCOUNTING_PERIOD_CLOSED") {
    res.status(409).json({ error: CLOSED_PERIOD_MESSAGE }); return;
  }
  throw error;
}

router.get(path, async (_req, res) => {
  const result = await db.execute(sql`
    SELECT prepaid.id, prepaid.kind, prepaid.reference, prepaid.customer_name AS "customerName",
      prepaid.original_amount AS "originalAmount", prepaid.expiry_date AS "expiryDate", entry.entry_date AS date,
      prepaid.journal_entry_id AS "journalEntryId",
      prepaid.original_amount - COALESCE(changes.used, 0) AS remaining
    FROM cas_private.accounting_prepaid_balances prepaid
    JOIN journal_entries entry ON entry.id = prepaid.journal_entry_id
    LEFT JOIN LATERAL (
      SELECT SUM(change.amount) AS used
      FROM cas_private.accounting_prepaid_movements change
      JOIN journal_entries txn ON txn.id = change.journal_entry_id
      WHERE change.balance_id = prepaid.id AND txn.status = 'posted'
    ) changes ON true
    WHERE entry.status = 'posted'
    ORDER BY entry.entry_date DESC, prepaid.id DESC
  `);
  const funds = await paymentFundsAccounts(db);
  res.json({ balances: result.rows, funds: funds.filter((account) => account.code !== "1010") });
});

router.post(path, async (req, res) => {
  const { kind, date, expiryDate: rawExpiry, fundsAccountId, confirmed } = req.body ?? {};
  const reference = label(req.body?.reference, 100);
  const customerName = label(req.body?.customerName, 160);
  const amount = parseLedgerAmount(req.body?.amount);
  const expiryDate = rawExpiry || null;
  if (!prepaidKinds.includes(kind) || !reference || !customerName || !validId(fundsAccountId) ||
      !amount || amount.minorUnits <= 0n || !isCalendarDate(date) ||
      (expiryDate !== null && (!isCalendarDate(expiryDate) || expiryDate < date)) || confirmed !== true) {
    res.status(400).json({ error: "Enter the customer, source reference, received amount, payment account and valid dates." });
    return;
  }
  const actor = req.session.staffId!;
  const ref = reference.toUpperCase();
  const prepaidKind = kind as (typeof prepaidKinds)[number];
  try {
    const result = await db.transaction(async (tx) => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(1128354566, hashtext(${kind + ":" + ref}))`);
      const [prior] = await tx.select({ record: balances, date: journals.entryDate, actor: journals.createdBy, status: journals.status })
        .from(balances).innerJoin(journals, eq(journals.id, balances.journalEntryId))
        .where(and(eq(balances.kind, kind), eq(balances.reference, ref)));
      if (prior) {
        const [fundsLine] = await tx.select({ accountId: lines.accountId }).from(lines)
          .where(and(eq(lines.journalEntryId, prior.record.journalEntryId), sql`${lines.debit} > 0`));
        if (prior.actor === actor && prior.status === "posted" && prior.date === date && prior.record.expiryDate === expiryDate &&
            prior.record.customerName === customerName && prior.record.originalAmount === formatMoney(amount.minorUnits) &&
            fundsLine?.accountId === fundsAccountId) return { status: 200, id: prior.record.id };
        throw new PaymentError("This prepaid reference has already been recorded.");
      }
      await assertOpenPeriod(tx, date);
      await ensureDefaultAccounts(tx);
      const funds = (await paymentFundsAccounts(tx)).find((account) => account.id === fundsAccountId && account.code !== "1010");
      const [liability] = await tx.select({ id: accountsTable.id }).from(accountsTable)
        .where(and(eq(accountsTable.code, liabilityCodes[prepaidKind]), eq(accountsTable.type, "liability"), eq(accountsTable.isActive, true)));
      if (!funds || !liability) throw new PaymentError("The cash, bank or liability account is unavailable.");
      const [journal] = await tx.insert(journals).values({
        entryDate: date, description: `Prepaid ${kind} · ${ref} · ${customerName}`,
        referenceType: "accounting_prepaid_balance", source: "prepaid", createdBy: actor,
      }).returning();
      const value = formatMoney(amount.minorUnits);
      await tx.insert(lines).values([
        { journalEntryId: journal.id, accountId: funds.id, debit: value },
        { journalEntryId: journal.id, accountId: liability.id, credit: value },
      ]);
      const [created] = await tx.insert(balances).values({
        kind, reference: ref, customerName, originalAmount: value, liabilityAccountId: liability.id, journalEntryId: journal.id, expiryDate,
      }).returning();
      await audit(tx, "post", "accounting_prepaid_balance", created.id, null, created, actor);
      return { status: 201, id: created.id };
    });
    res.status(result.status).json({ id: result.id });
  } catch (error) { handleError(error, res); }
});

router.get(`${path}/:id/movements`, async (req, res) => {
  const id = Number(req.params.id);
  if (!validId(id)) { res.status(400).json({ error: "Choose a prepaid balance." }); return; }
  res.json(await db.select({ id: movements.id, movement: movements.movement, amount: movements.amount,
    journalEntryId: movements.journalEntryId, date: journals.entryDate, description: journals.description, status: journals.status })
    .from(movements).innerJoin(journals, eq(journals.id, movements.journalEntryId))
    .where(eq(movements.balanceId, id)).orderBy(desc(journals.entryDate), desc(movements.id)));
});

router.post(`${path}/:id/movements`, async (req, res) => {
  const id = Number(req.params.id);
  const { date, movement, accountId, requestKey, confirmed } = req.body ?? {};
  const reason = label(req.body?.reason, 180);
  const amount = parseLedgerAmount(req.body?.amount);
  if (!validId(id) || !isCalendarDate(date) || !validId(accountId) || !amount || amount.minorUnits <= 0n ||
      !reason || confirmed !== true || (movement !== "use" && movement !== "refund" && movement !== "expiry") ||
      typeof requestKey !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(requestKey)) {
    res.status(400).json({ error: "Confirm the amount, date, reason and approved ledger account." }); return;
  }

  const actor = req.session.staffId!;
  const description = `Prepaid ${movement} · ${reason}`;
  const value = formatMoney(amount.minorUnits);
  try {
    const result = await db.transaction(async (tx) => {
      const [balance] = await tx.select({ record: balances, date: journals.entryDate, status: journals.status })
        .from(balances).innerJoin(journals, eq(journals.id, balances.journalEntryId))
        .where(eq(balances.id, id)).for("update", { of: journals });
      if (!balance) throw new PaymentError("Prepaid balance not found.", 404);
      await tx.execute(sql`SELECT pg_advisory_xact_lock(1128354567, hashtext(${requestKey.toLowerCase()}))`);
      const [prior] = await tx.select({ record: movements, date: journals.entryDate, description: journals.description, actor: journals.createdBy })
        .from(movements).innerJoin(journals, eq(journals.id, movements.journalEntryId)).where(eq(movements.requestKey, requestKey));
      if (prior) {
        const [credit] = await tx.select({ id: lines.accountId }).from(lines)
          .where(and(eq(lines.journalEntryId, prior.record.journalEntryId), sql`${lines.credit} > 0`));
        if (prior.actor === actor && prior.record.balanceId === id && prior.record.movement === movement &&
            prior.date === date && prior.description === description && prior.record.amount === value && credit?.id === accountId) {
          return { status: 200, id: prior.record.id };
        }
        throw new PaymentError("This request key already belongs to another prepaid change.");
      }
      if (balance.status !== "posted" || date < balance.date) throw new PaymentError("Choose an active balance and a date after receipt.");
      if (movement === "expiry" && (!balance.record.expiryDate || date <= balance.record.expiryDate)) {
        throw new PaymentError("Record an expiry after the agreed expiry date.");
      }
      if (movement === "use" && balance.record.expiryDate && date > balance.record.expiryDate) {
        throw new PaymentError("This balance was past its expiry date when used.");
      }
      const [usage] = await tx.select({ used: sql<string>`COALESCE(SUM(${movements.amount}), 0)` }).from(movements)
        .innerJoin(journals, eq(journals.id, movements.journalEntryId))
        .where(and(eq(movements.balanceId, id), eq(journals.status, "posted")));
      const remaining = parseLedgerAmount(balance.record.originalAmount)!.minorUnits - parseLedgerAmount(usage.used)!.minorUnits;
      if (amount.minorUnits > remaining) throw new PaymentError("This amount exceeds the outstanding prepaid balance.");
      if (movement === "expiry" && amount.minorUnits !== remaining) throw new PaymentError("Record expiry for the full remaining balance.");
      await assertOpenPeriod(tx, date);
      const [account] = await tx.select().from(accountsTable).where(and(eq(accountsTable.id, accountId), eq(accountsTable.isActive, true)));
      const valid = movement === "refund"
        ? (await paymentFundsAccounts(tx)).some((funds) => funds.id === accountId && funds.code !== "1010")
        : account?.type === "revenue" || (movement === "expiry" && account?.type === "liability");
      if (!valid || accountId === balance.record.liabilityAccountId) throw new PaymentError("Choose the approved account for this change.");
      const [journal] = await tx.insert(journals).values({
        entryDate: date, description, referenceType: "accounting_prepaid_movement", referenceId: id, source: "prepaid", createdBy: actor,
      }).returning();
      await tx.insert(lines).values([
        { journalEntryId: journal.id, accountId: balance.record.liabilityAccountId, debit: value },
        { journalEntryId: journal.id, accountId, credit: value },
      ]);
      const [created] = await tx.insert(movements).values({ requestKey, balanceId: id, movement, amount: value, journalEntryId: journal.id }).returning();
      await audit(tx, "post", "accounting_prepaid_movement", created.id, null, created, actor);
      return { status: 201, id: created.id };
    });
    res.status(result.status).json({ id: result.id });
  } catch (error) { handleError(error, res); }
});

router.post(`${path}/:id/extend`, async (req, res) => {
  const id = Number(req.params.id);
  const { expiryDate, previousExpiryDate } = req.body ?? {};
  const reason = label(req.body?.reason, 180);
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Dubai" }).format(new Date());
  if (!validId(id) || !isCalendarDate(expiryDate) || !isCalendarDate(previousExpiryDate) || expiryDate <= previousExpiryDate ||
      expiryDate < today || !reason) {
    res.status(400).json({ error: "Choose a later expiry date and enter the reason." }); return;
  }
  try {
    const [updated] = await db.transaction(async (tx) => {
      const [balance] = await tx.select({ record: balances, status: journals.status }).from(balances)
        .innerJoin(journals, eq(journals.id, balances.journalEntryId))
        .where(eq(balances.id, id)).for("update", { of: journals });
      if (!balance || balance.status !== "posted" || balance.record.expiryDate !== previousExpiryDate) {
        throw new PaymentError("This balance or expiry date changed. Refresh and review it.");
      }
      const [expiry] = await tx.select({ id: movements.id }).from(movements)
        .innerJoin(journals, eq(journals.id, movements.journalEntryId))
        .where(and(eq(movements.balanceId, id), eq(movements.movement, "expiry"), eq(journals.status, "posted"))).limit(1);
      if (expiry) throw new PaymentError("Reverse the posted expiry before extending this balance.");
      const changes = await tx.update(balances).set({ expiryDate }).where(eq(balances.id, id)).returning();
      await audit(tx, "extend_expiry", "accounting_prepaid_balance", id, { expiryDate: previousExpiryDate }, { expiryDate, reason }, req.session.staffId);
      return changes;
    });
    res.json({ id: updated.id, expiryDate: updated.expiryDate });
  } catch (error) { handleError(error, res); }
});

export default router;
