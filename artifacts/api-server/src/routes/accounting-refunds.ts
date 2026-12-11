import { Router, type IRouter } from "express";
import { and, desc, eq, getTableColumns, sql } from "drizzle-orm";
import {
  accountingPaymentsTable as payments, accountingRefundsTable as refunds, accountsTable,
  db, journalEntriesTable as journals, journalLinesTable as lines,
} from "@workspace/db";
import { assertOpenPeriod, audit, CLOSED_PERIOD_MESSAGE, isCalendarDate, parseLedgerAmount } from "../services/accounting";
import { canApprovePayment, lockPaymentSource, PaymentError, paymentFundsAccounts } from "../services/accounting-payments";
import { formatMoney } from "../services/document-vat";

const router: IRouter = Router();
const path = "/accounting/payments/:id/refunds";
const { requestKey: _requestKey, ...fields } = getTableColumns(refunds);

function validId(value: unknown) {
  const id = Number(value);
  return (typeof value === "number" || (typeof value === "string" && /^\d+$/.test(value))) &&
    Number.isInteger(id) && id > 0 && id <= 2147483647 ? id : null;
}

router.get(path, async (req, res) => {
  const id = validId(req.params.id);
  if (!id) { res.status(400).json({ error: "Select a valid payment." }); return; }
  res.json(await db.select({ ...fields, date: journals.entryDate, status: journals.status })
    .from(refunds).innerJoin(journals, eq(refunds.journalEntryId, journals.id))
    .where(eq(refunds.paymentId, id)).orderBy(desc(journals.entryDate), desc(refunds.id)));
});

router.post(path, async (req, res) => {
  const id = validId(req.params.id);
  const { date, requestKey, reference: rawReference } = req.body ?? {};
  const fundsAccountId = validId(req.body?.fundsAccountId);
  const reason = typeof req.body?.reason === "string" ? req.body.reason.trim() : "";
  const reference = typeof rawReference === "string" ? rawReference.trim() || null : null;
  const amount = parseLedgerAmount(req.body?.amount);
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Dubai" }).format(new Date());
  if (!id || !fundsAccountId || !isCalendarDate(date) || date > today || !reason || reason.length > 240 ||
      !amount || amount.minorUnits <= 0n || (rawReference != null && typeof rawReference !== "string") ||
      (reference?.length ?? 0) > 120 || typeof requestKey !== "string" ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(requestKey)) {
    res.status(400).json({ error: "Enter a cash or bank account, refund date, positive amount and reason." });
    return;
  }
  const actor = req.session.staffId!;
  try {
    const result = await db.transaction(async (tx) => {
      if (!await canApprovePayment(tx, actor, req.session.role)) {
        throw new PaymentError("You do not have payment approval permission.", 403);
      }
      const [initial] = await tx.select({ sourceLineId: payments.sourceLineId }).from(payments).where(eq(payments.id, id));
      if (!initial) throw new PaymentError("The payment was not found.", 404);
      await lockPaymentSource(tx, initial.sourceLineId);
      await tx.execute(sql`SELECT pg_advisory_xact_lock(1128354562, hashtext(${requestKey.toLowerCase()}))`);
      const [prior] = await tx.select({ ...fields, date: journals.entryDate }).from(refunds)
        .innerJoin(journals, eq(refunds.journalEntryId, journals.id)).where(eq(refunds.requestKey, requestKey));
      if (prior) {
        if (prior.paymentId !== id || prior.createdBy !== actor || prior.date !== date || prior.fundsAccountId !== fundsAccountId ||
            prior.amount !== formatMoney(amount.minorUnits) || prior.reason !== reason || prior.reference !== reference) {
          throw new PaymentError("This request key already belongs to a different refund.");
        }
        return { status: 200, body: prior };
      }
      const [payment] = await tx.select().from(payments).where(eq(payments.id, id));
      if (payment.status !== "approved" || (!payment.postingId && payment.batchId === null) || date < payment.paymentDate) {
        throw new PaymentError("Choose an approved payment and a date on or after its payment date.");
      }

      const [source] = await tx.select({ line: lines, code: accountsTable.code, status: journals.status }).from(lines)
        .innerJoin(accountsTable, eq(accountsTable.id, lines.accountId))
        .innerJoin(journals, eq(journals.id, lines.journalEntryId)).where(eq(lines.id, payment.sourceLineId));
      const funds = (await paymentFundsAccounts(tx)).find((account) => account.id === fundsAccountId);
      if (!source || source.status !== "posted" || !["1100", "2000"].includes(source.code) || !funds || funds.code === "1010") {
        throw new PaymentError("This refund requires a posted balance and an active cash or bank account.");
      }
      const [total] = await tx.select({ amount: sql<string>`COALESCE(SUM(${refunds.amount}), 0)` }).from(refunds)
        .innerJoin(journals, eq(refunds.journalEntryId, journals.id))
        .where(and(eq(refunds.paymentId, id), eq(journals.status, "posted")));
      if (amount.minorUnits + parseLedgerAmount(total.amount)!.minorUnits > parseLedgerAmount(payment.amount)!.minorUnits) {
        throw new PaymentError("The refund exceeds the amount remaining on this payment.");
      }
      await assertOpenPeriod(tx, date);
      const value = formatMoney(amount.minorUnits);
      const customer = source.code === "1100";
      const description = `Refund for payment #${id} · ${reason}`;
      const [journal] = await tx.insert(journals).values({
        entryDate: date, description, referenceType: "accounting_refund", referenceId: id,
        source: "accounting_refund", createdBy: actor,
      }).returning();
      await tx.insert(lines).values([
        { journalEntryId: journal.id, accountId: source.line.accountId, counterpartyId: source.line.counterpartyId,
          description, debit: customer ? value : "0.00", credit: customer ? "0.00" : value },
        { journalEntryId: journal.id, accountId: fundsAccountId, counterpartyId: source.line.counterpartyId,
          description, debit: customer ? "0.00" : value, credit: customer ? value : "0.00" },
      ]);
      const [refund] = await tx.insert(refunds).values({
        requestKey, paymentId: id, fundsAccountId, journalEntryId: journal.id, amount: value, reason, reference, createdBy: actor,
      }).returning(fields);
      await audit(tx, "post", "accounting_refund", refund.id, null, { ...refund, date }, actor);
      return { status: 201, body: { ...refund, date } };
    });
    res.status(result.status).json(result.body);
  } catch (error) {
    if (error instanceof PaymentError) { res.status(error.status).json({ error: error.message }); return; }
    if (error instanceof Error && error.message === "ACCOUNTING_PERIOD_CLOSED") {
      res.status(409).json({ error: CLOSED_PERIOD_MESSAGE }); return;
    }
    throw error;
  }
});

export default router;
