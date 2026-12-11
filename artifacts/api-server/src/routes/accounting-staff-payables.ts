import { Router, type IRouter, type Response } from "express";
import { and, desc, eq, gte, inArray, lte, sql } from "drizzle-orm";
import {
  accountingStaffPayablesTable as payables, accountingStaffPayoutsTable as payouts, accountsTable, db,
  journalEntriesTable as journals, journalLinesTable as lines, staffTable, tipsTable, wagePaymentsTable,
} from "@workspace/db";
import { assertOpenPeriod, audit, CLOSED_PERIOD_MESSAGE, ensureDefaultAccounts, isCalendarDate, parseLedgerAmount } from "../services/accounting";
import { requireAccountingAccess } from "../services/accounting-access";
import { PaymentError, paymentFundsAccounts } from "../services/accounting-payments";
import { formatMoney, moneyLimit } from "../services/document-vat";

const router: IRouter = Router();
const path = "/accounting/staff-payables";
router.use(path, requireAccountingAccess("manage_staff_payables"));

function validId(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value > 0 && value <= 2147483647;
}
function validKey(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
}
function handleError(error: unknown, res: Response) {
  if (error instanceof PaymentError) { res.status(error.status).json({ error: error.message }); return; }
  if (error instanceof Error && error.message === "ACCOUNTING_PERIOD_CLOSED") {
    res.status(409).json({ error: CLOSED_PERIOD_MESSAGE }); return;
  }
  throw error;
}

router.get(path, async (_req, res) => {
  const [staff, funds, items, tips, history] = await Promise.all([
    db.select({ id: staffTable.id, name: staffTable.name, isActive: staffTable.isActive }).from(staffTable).orderBy(staffTable.name),
    paymentFundsAccounts(db),
    db.select({ id: payables.id, staffId: payables.staffId, kind: payables.kind, amount: payables.amount, periodFrom: payables.periodFrom,
      periodTo: payables.periodTo, journalEntryId: payables.journalEntryId, payoutJournalId: payables.payoutJournalId, date: journals.entryDate })
      .from(payables).innerJoin(journals, eq(journals.id, payables.journalEntryId))
      .where(eq(journals.status, "posted")).orderBy(desc(journals.entryDate), desc(payables.id)),
    db.select({ id: tipsTable.id, staffId: tipsTable.staffId, amount: tipsTable.amount, createdAt: tipsTable.createdAt })
      .from(tipsTable).where(sql`NOT EXISTS (
        SELECT 1 FROM cas_private.accounting_staff_payables p JOIN journal_entries j ON p.journal_entry_id = j.id
        WHERE p.tip_id = ${tipsTable.id} AND j.status = 'posted'
      )`).orderBy(desc(tipsTable.createdAt)),
    db.select({ id: payouts.id, staffId: payouts.staffId, salary: payouts.salary, wagePaymentId: payouts.wagePaymentId,
      journalEntryId: payouts.journalEntryId, date: journals.entryDate, status: journals.status })
      .from(payouts).innerJoin(journals, eq(journals.id, payouts.journalEntryId)).orderBy(desc(payouts.id)),
  ]);
  res.json({ staff, funds: funds.filter((account) => account.code !== "1010"), items, tips, history });
});

router.post(path, async (req, res) => {
  const { staffId, kind, tipId, fundsAccountId, amount: rawAmount, periodFrom, periodTo, date, requestKey, confirmed } = req.body ?? {};
  const memo = typeof req.body?.memo === "string" ? req.body.memo.trim() : "";
  const entered = parseLedgerAmount(rawAmount);
  if (!validId(staffId) || (kind !== "tip" && kind !== "commission") || !isCalendarDate(periodFrom) ||
      !isCalendarDate(periodTo) || !isCalendarDate(date) || periodFrom > periodTo || date < periodTo ||
      !validKey(requestKey) || confirmed !== true || !memo || memo.length > 160 ||
      (kind === "tip" ? !validId(tipId) || !validId(fundsAccountId) : !entered || entered.minorUnits <= 0n)) {
    res.status(400).json({ error: "Enter an employee, period and date, and confirm the amount and reference." });
    return;
  }

  try {
    const result = await db.transaction(async (tx) => {
      const [staff] = await tx.select({ id: staffTable.id }).from(staffTable).where(eq(staffTable.id, staffId)).for("update");
      if (!staff) throw new PaymentError("Employee not found.", 404);
      await tx.execute(sql`SELECT pg_advisory_xact_lock(1128354564, hashtext(${requestKey.toLowerCase()}))`);
      const [prior] = await tx.select({ id: payables.id, staffId: payables.staffId, kind: payables.kind, tipId: payables.tipId,
        date: journals.entryDate, description: journals.description, createdBy: journals.createdBy, journalId: journals.id, amount: payables.amount, periodFrom: payables.periodFrom, periodTo: payables.periodTo })
        .from(payables).innerJoin(journals, eq(journals.id, payables.journalEntryId)).where(eq(payables.requestKey, requestKey));
      const description = `Staff ${kind} for employee #${staffId} · ${memo}`;
      if (prior) {
        const [debit] = await tx.select({ accountId: lines.accountId }).from(lines)
          .where(and(eq(lines.journalEntryId, prior.journalId), sql`${lines.debit} > 0`));
        if (prior.createdBy !== req.session.staffId || (kind === "tip" && debit?.accountId !== fundsAccountId) ||
            prior.staffId !== staffId || prior.kind !== kind || prior.periodFrom !== periodFrom || prior.periodTo !== periodTo ||
            prior.date !== date || prior.description !== description || (kind === "tip" ? prior.tipId !== tipId : prior.amount !== formatMoney(entered!.minorUnits))) {
          throw new PaymentError("This request belongs to a different staff payable.");
        }
        return { status: 200, id: prior.id };
      }
      const [overlap] = await tx.select({ id: payables.id }).from(payables)
        .innerJoin(journals, eq(journals.id, payables.journalEntryId))
        .where(and(eq(payables.staffId, staffId), eq(payables.kind, kind), eq(journals.status, "posted"),
          kind === "tip" ? eq(payables.tipId, tipId) : and(lte(payables.periodFrom, periodTo), gte(payables.periodTo, periodFrom)),
        )).limit(1);
      if (overlap) throw new PaymentError("This tip or an overlapping commission period has already been recorded.");
      await assertOpenPeriod(tx, date);
      await ensureDefaultAccounts(tx);
      const [liability] = await tx.select().from(accountsTable).where(and(
        eq(accountsTable.code, kind === "tip" ? "2500" : "2510"), eq(accountsTable.type, "liability"), eq(accountsTable.isActive, true),
      ));
      let amount = entered?.minorUnits;
      let debitId: number | undefined;
      if (kind === "tip") {
        const [tip] = await tx.select().from(tipsTable).where(and(eq(tipsTable.id, tipId), eq(tipsTable.staffId, staffId)));
        const tipDate = tip && new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Dubai" }).format(tip.createdAt);
        if (!tip || !tipDate || tipDate < periodFrom || tipDate > periodTo) throw new PaymentError("Choose this employee’s tip from the selected period.");
        amount = parseLedgerAmount(tip.amount)?.minorUnits;
        debitId = (await paymentFundsAccounts(tx)).find((account) => account.id === fundsAccountId && account.code !== "1010")?.id;
      } else {
        const [expense] = await tx.select({ id: accountsTable.id }).from(accountsTable)
          .where(and(eq(accountsTable.code, "6110"), eq(accountsTable.type, "expense"), eq(accountsTable.isActive, true)));
        debitId = expense?.id;
      }
      if (!amount || amount <= 0n || !debitId || !liability) throw new PaymentError("Review the amount and the ledger accounts.");

      const [journal] = await tx.insert(journals).values({
        entryDate: date, description, source: "staff_payable", referenceType: "accounting_staff_payable", createdBy: req.session.staffId,
      }).returning({ id: journals.id });
      const value = formatMoney(amount);
      await tx.insert(lines).values([
        { journalEntryId: journal.id, accountId: debitId, debit: value },
        { journalEntryId: journal.id, accountId: liability.id, credit: value },
      ]);
      const [payable] = await tx.insert(payables).values({
        requestKey, staffId, kind, tipId: kind === "tip" ? tipId : null, amount: value,
        periodFrom, periodTo, journalEntryId: journal.id,
      }).returning();
      await audit(tx, "post", "accounting_staff_payable", payable.id, null, payable, req.session.staffId);
      return { status: 201, id: payable.id };
    });
    res.status(result.status).json({ id: result.id });
  } catch (error) { handleError(error, res); }
});

router.post(`${path}/payout`, async (req, res) => {
  const { staffId, payableIds, date, fundsAccountId, requestKey, confirmed } = req.body ?? {};
  const salary = parseLedgerAmount(req.body?.salary);
  const reference = typeof req.body?.reference === "string" ? req.body.reference.trim() : "";
  if (!validId(staffId) || !validId(fundsAccountId) || !validKey(requestKey) || confirmed !== true ||
      !Array.isArray(payableIds) || payableIds.length < 1 || payableIds.length > 100 || !payableIds.every(validId) ||
      new Set(payableIds).size !== payableIds.length || !isCalendarDate(date) || !salary || salary.minorUnits >= 10n ** 10n ||
      !reference || reference.length > 160) {
    res.status(400).json({ error: "Choose the employee, amounts to pay, date, bank or cash account and payment reference." });
    return;
  }
  const ids = [...payableIds].sort((a, b) => a - b);
  try {
    const result = await db.transaction(async (tx) => {
      const [staff] = await tx.select({ id: staffTable.id }).from(staffTable).where(eq(staffTable.id, staffId)).for("update");
      if (!staff) throw new PaymentError("Employee not found.", 404);
      await tx.execute(sql`SELECT pg_advisory_xact_lock(1128354565, hashtext(${requestKey.toLowerCase()}))`);
      const description = `Staff payout for employee #${staffId} · ${reference}`;
      const [prior] = await tx.select({ id: payouts.id, staffId: payouts.staffId, salary: payouts.salary,
        payableIds: payouts.payableIds, date: journals.entryDate, description: journals.description, createdBy: journals.createdBy, journalId: journals.id })
        .from(payouts).innerJoin(journals, eq(journals.id, payouts.journalEntryId)).where(eq(payouts.requestKey, requestKey));
      if (prior) {
        const [credit] = await tx.select({ accountId: lines.accountId }).from(lines)
          .where(and(eq(lines.journalEntryId, prior.journalId), sql`${lines.credit} > 0`));
        if (prior.createdBy !== req.session.staffId || credit?.accountId !== fundsAccountId ||
            prior.staffId !== staffId || prior.date !== date || prior.description !== description || prior.salary !== formatMoney(salary.minorUnits) ||
            prior.payableIds.join(",") !== ids.join(",")) throw new PaymentError("This request belongs to a different payout.");
        return { status: 200, id: prior.id };
      }

      const selected = await tx.select({ payable: payables, date: journals.entryDate, status: journals.status })
        .from(payables).innerJoin(journals, eq(journals.id, payables.journalEntryId))
        .where(and(eq(payables.staffId, staffId), inArray(payables.id, ids)));
      if (selected.length !== ids.length || selected.some(({ payable, status, date: accrualDate }) =>
        status !== "posted" || payable.payoutJournalId !== null || accrualDate > date)) {
        throw new PaymentError("A selected payable is already settled, reversed or dated after this payout.");
      }
      const { periodFrom, periodTo } = selected[0].payable;
      if (selected.some(({ payable }) => payable.periodFrom !== periodFrom || payable.periodTo !== periodTo)) {
        throw new PaymentError("Choose amounts for one staff pay period.");
      }
      const funds = (await paymentFundsAccounts(tx)).find((account) => account.id === fundsAccountId && account.code !== "1010");
      if (!funds) throw new PaymentError("Choose an active cash or bank account.");
      if (salary.minorUnits > 0n) {
        const [existingPay] = await tx.select({ id: wagePaymentsTable.id }).from(wagePaymentsTable).where(and(
          eq(wagePaymentsTable.staffId, staffId), lte(wagePaymentsTable.periodFrom, periodTo), gte(wagePaymentsTable.periodTo, periodFrom),
          sql`${wagePaymentsTable.amount} > 0`,
          sql`NOT EXISTS (
            SELECT 1 FROM cas_private.accounting_staff_payouts p
            JOIN journal_entries j ON j.id = p.journal_entry_id
            WHERE p.wage_payment_id = ${wagePaymentsTable.id} AND (p.salary = 0 OR j.status = 'reversed')
          )`,
        )).limit(1);
        if (existingPay) throw new PaymentError("There is already a payroll payment for this period. Record these amounts separately.");
      }
      await assertOpenPeriod(tx, date);
      let total = salary.minorUnits;
      let commission = 0n;
      const accrualIds = selected.map(({ payable }) => payable.journalEntryId);
      const liabilityLines = await tx.select({ line: lines, type: accountsTable.type }).from(lines)
        .innerJoin(accountsTable, eq(accountsTable.id, lines.accountId)).where(inArray(lines.journalEntryId, accrualIds));
      const settlementLines = selected.map(({ payable }) => {
        const amount = parseLedgerAmount(payable.amount)!.minorUnits;
        total += amount;
        if (payable.kind === "commission") commission += amount;
        const liability = liabilityLines.find(({ line, type }) => line.journalEntryId === payable.journalEntryId && type === "liability" &&
          parseLedgerAmount(line.credit)!.minorUnits === amount);
        if (!liability) throw new PaymentError("The original staff liability is missing.");
        return { accountId: liability.line.accountId, debit: payable.amount };
      });
      if (total >= moneyLimit || salary.minorUnits + commission >= 10n ** 10n) throw new PaymentError("The payout exceeds the supported range.");
      const [journal] = await tx.insert(journals).values({
        entryDate: date, description, source: "staff_payout", referenceType: "accounting_staff_payout", createdBy: req.session.staffId,
      }).returning({ id: journals.id });
      if (salary.minorUnits > 0n) {
        const [wages] = await tx.select({ id: accountsTable.id }).from(accountsTable)
          .where(and(eq(accountsTable.code, "6100"), eq(accountsTable.type, "expense"), eq(accountsTable.isActive, true)));
        if (!wages) throw new PaymentError("The Staff Wages account is unavailable.");
        settlementLines.push({ accountId: wages.id, debit: formatMoney(salary.minorUnits) });
      }
      await tx.insert(lines).values([
        ...settlementLines.map((line) => ({ ...line, journalEntryId: journal.id })),
        { journalEntryId: journal.id, accountId: fundsAccountId, credit: formatMoney(total) },
      ]);
      let wagePaymentId: number | undefined;
      if (salary.minorUnits + commission > 0n) {
        const [wage] = await tx.insert(wagePaymentsTable).values({
          staffId, periodFrom, periodTo, paymentDate: date, amount: formatMoney(salary.minorUnits + commission),
          paymentMethod: funds.code === "1000" ? "cash" : "bank_transfer", notes: `Accounting payout journal #${journal.id}`,
        }).returning({ id: wagePaymentsTable.id });
        wagePaymentId = wage.id;
      }
      await tx.update(payables).set({ payoutJournalId: journal.id }).where(inArray(payables.id, ids));
      const [payout] = await tx.insert(payouts).values({
        requestKey, staffId, journalEntryId: journal.id, wagePaymentId, payableIds: ids, salary: formatMoney(salary.minorUnits),
      }).returning();
      await audit(tx, "post", "accounting_staff_payout", payout.id, null, payout, req.session.staffId);
      return { status: 201, id: payout.id };
    });
    res.status(result.status).json({ id: result.id });
  } catch (error) { handleError(error, res); }
});

export default router;
