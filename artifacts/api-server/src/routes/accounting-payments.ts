import { Router, type IRouter, type Request, type Response } from "express";
import { and, desc, eq, sql } from "drizzle-orm";
import {
  accountingPaymentBatchesTable as batches, accountingPaymentsTable as payments, db, journalEntriesTable, journalLinesTable,
  paymentApproversTable, staffTable,
} from "@workspace/db";
import { requireRole } from "../middleware/auth";
import { assertOpenPeriod, audit, CLOSED_PERIOD_MESSAGE, isCalendarDate, parseLedgerAmount } from "../services/accounting";
import { canApprovePayment, lockPaymentSource, openPaymentBalances, PaymentError, paymentFundsAccounts } from "../services/accounting-payments";

const router: IRouter = Router();
const path = "/accounting/payments";

function numericId(value: unknown) {
  if (typeof value !== "string" && typeof value !== "number") return null;
  const id = Number(value);
  return Number.isInteger(id) && id > 0 && id <= 2147483647 ? id : null;
}

function handlePaymentError(error: unknown, res: Response) {
  if (error instanceof PaymentError) {
    res.status(error.status).json({ error: error.message });
    return;
  }
  if (error instanceof Error && error.message === "ACCOUNTING_PERIOD_CLOSED") {
    res.status(409).json({ error: CLOSED_PERIOD_MESSAGE });
    return;
  }
  throw error;
}

router.get(path, async (req, res) => {
  const [balances, accounts, history, canApprove] = await Promise.all([
    openPaymentBalances(db),
    paymentFundsAccounts(db),
    db.select({ payment: payments, batchPostingId: batches.postingId, source: journalEntriesTable.description, sourceJournalId: journalEntriesTable.id })
      .from(payments)
      .leftJoin(batches, eq(batches.id, payments.batchId))
      .innerJoin(journalLinesTable, eq(journalLinesTable.id, payments.sourceLineId))
      .innerJoin(journalEntriesTable, eq(journalEntriesTable.id, journalLinesTable.journalEntryId))
      .orderBy(sql`CASE WHEN ${payments.status} = 'pending' THEN 0 ELSE 1 END`, desc(payments.id)),
    canApprovePayment(db, req.session.staffId!, req.session.role),
  ]);
  res.json({
    balances, accounts, canApprove, canManageApprovers: req.session.role === "admin",
    history: history.map(({ batchPostingId, ...row }) => ({ ...row, payment: { ...row.payment, postingId: row.payment.postingId ?? batchPostingId }, canCancel: canApprove || row.payment.recordedBy === req.session.staffId })),
  });
});

router.post(path, async (req, res) => {
  const { requestKey, sourceLineId: source, fundsAccountId: funds, amount: rawAmount, paymentDate, reference: rawReference } = req.body ?? {};
  const sourceLineId = numericId(source);
  const fundsAccountId = numericId(funds);
  const amount = parseLedgerAmount(rawAmount);
  const reference = typeof rawReference === "string" ? rawReference.trim() || null : null;
  if (typeof requestKey !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(requestKey) ||
      !sourceLineId || !fundsAccountId || !amount || amount.minorUnits <= 0n || !isCalendarDate(paymentDate) ||
      (rawReference != null && typeof rawReference !== "string") || (reference?.length ?? 0) > 200) {
    res.status(400).json({ error: "Enter a balance, payment account, date, positive amount with up to two decimals, and a reference of up to 200 characters." });
    return;
  }

  try {
    const result = await db.transaction(async (tx) => {
      await lockPaymentSource(tx, sourceLineId);
      const actor = req.session.staffId!;
      const readRetry = async () => {
        const [prior] = await tx.select().from(payments).where(eq(payments.requestKey, requestKey));
        if (!prior) return null;
        if (prior.recordedBy !== actor || prior.sourceLineId !== sourceLineId || prior.fundsAccountId !== fundsAccountId ||
            parseLedgerAmount(prior.amount)?.minorUnits !== amount.minorUnits || prior.paymentDate !== paymentDate || prior.reference !== reference) {
          throw new PaymentError("This request was already used for a different payment.");
        }
        return prior;
      };
      const prior = await readRetry();
      if (prior) return { payment: prior, status: 200 };

      const [balance] = await openPaymentBalances(tx, sourceLineId);
      const account = (await paymentFundsAccounts(tx)).find((row) => row.id === fundsAccountId);
      if (!balance) throw new PaymentError("This journal line is not available for payment.");
      if (!account || (balance.accountCode === "2000" && account.code === "1010")) {
        throw new PaymentError("Choose a valid payment account for this balance.", 400);
      }
      const available = parseLedgerAmount(balance.available);
      if (!available || amount.minorUnits > available.minorUnits) {
        throw new PaymentError("The amount exceeds what is available after pending and approved payments.");
      }
      if (paymentDate < balance.date) throw new PaymentError("The payment date must be on or after the balance date.", 400);
      await assertOpenPeriod(tx, paymentDate);
      const [payment] = await tx.insert(payments)
        .values({ requestKey, sourceLineId, fundsAccountId, amount: amount.decimal, paymentDate, reference, recordedBy: actor })
        .onConflictDoNothing({ target: payments.requestKey }).returning();
      if (!payment) {
        const raced = await readRetry();
        if (!raced) throw new PaymentError("Could not record the payment. Try again.");
        return { payment: raced, status: 200 };
      }
      await audit(tx, "record", "accounting_payment", payment.id, null, payment, actor);
      return { payment, status: 201 };
    });
    res.status(result.status).json(result.payment);
  } catch (error) {
    handlePaymentError(error, res);
  }
});

async function decide(req: Request, res: Response, action: "approve" | "cancel") {
  const id = numericId(req.params.id);
  if (!id) { res.status(400).json({ error: "Invalid payment." }); return; }
  try {
    const result = await db.transaction(async (tx) => {
      const actor = req.session.staffId!;
      const [initial] = await tx.select().from(payments).where(eq(payments.id, id));
      if (!initial) throw new PaymentError("The payment was not found.", 404);
      if (initial.batchId !== null) throw new PaymentError("Approve or cancel the entire split payment.");
      await lockPaymentSource(tx, initial.sourceLineId);
      const [payment] = await tx.select().from(payments).where(eq(payments.id, id));
      if (action === "approve" || payment.recordedBy !== actor) {
        if (!await canApprovePayment(tx, actor, req.session.role)) throw new PaymentError("You do not have payment approval permission.", 403);
      }
      if (payment.status === (action === "approve" ? "approved" : "cancelled")) return payment;
      if (payment.status !== "pending") throw new PaymentError("Only pending payments can be changed here.");

      const dateFields = action === "approve" ? { approvedBy: actor, approvedAt: new Date() } : {};
      let postingId: number | undefined;
      if (action === "approve") {
        const [balance] = await openPaymentBalances(tx, payment.sourceLineId);
        const remaining = parseLedgerAmount(balance?.remaining);
        const amount = parseLedgerAmount(payment.amount)!;
        const funds = (await paymentFundsAccounts(tx)).find((account) => account.id === payment.fundsAccountId);
        if (!balance || !remaining || amount.minorUnits > remaining.minorUnits || !funds ||
            (balance.accountCode === "2000" && funds.code === "1010")) {
          throw new PaymentError("The original balance or payment account changed. Review this payment before approving it.");
        }
        await assertOpenPeriod(tx, payment.paymentDate);
        const [line] = await tx.select().from(journalLinesTable).where(eq(journalLinesTable.id, payment.sourceLineId));
        const description = `Payment #${id} for journal #${balance.journalId}`;
        const [journal] = await tx.insert(journalEntriesTable).values({
          entryDate: payment.paymentDate, description, source: "payment",
          referenceType: "accounting_payment", referenceId: id, createdBy: actor,
        }).returning({ id: journalEntriesTable.id });
        const customerPayment = balance.accountCode === "1100";
        await tx.insert(journalLinesTable).values([
          { journalEntryId: journal.id, accountId: customerPayment ? funds.id : line.accountId,
            counterpartyId: line.counterpartyId, debit: payment.amount },
          { journalEntryId: journal.id, accountId: customerPayment ? line.accountId : funds.id,
            counterpartyId: line.counterpartyId, credit: payment.amount },
        ]);
        postingId = journal.id;
      }

      const [updated] = await tx.update(payments).set({
        status: action === "approve" ? "approved" : "cancelled", postingId, ...dateFields,
      }).where(eq(payments.id, id)).returning();
      await audit(tx, action, "accounting_payment", id, payment, updated, actor);
      return updated;
    });
    res.json(result);
  } catch (error) {
    handlePaymentError(error, res);
  }
}

router.post(`${path}/:id/approve`, (req, res) => decide(req, res, "approve"));
router.post(`${path}/:id/cancel`, (req, res) => decide(req, res, "cancel"));

router.get(`${path}/approvers`, requireRole("admin"), async (_req, res) => {
  const rows = await db.select({ id: staffTable.id, name: staffTable.name, grant: paymentApproversTable.staffId })
    .from(staffTable).leftJoin(paymentApproversTable, eq(paymentApproversTable.staffId, staffTable.id))
    .where(and(eq(staffTable.role, "manager"), eq(staffTable.isActive, true))).orderBy(staffTable.name);
  res.json(rows.map(({ id, name, grant }) => ({ id, name, allowed: grant !== null })));
});

router.put(`${path}/approvers/:id`, requireRole("admin"), async (req, res) => {
  const id = numericId(req.params.id);
  const { allowed } = req.body ?? {};
  if (!id || typeof allowed !== "boolean") { res.status(400).json({ error: "Invalid approval grant." }); return; }
  try {
    await db.transaction(async (tx) => {
      const [staff] = await tx.select({ id: staffTable.id }).from(staffTable)
        .where(and(eq(staffTable.id, id), eq(staffTable.role, "manager"), eq(staffTable.isActive, true))).for("update");
      if (!staff) throw new PaymentError("Active finance manager not found.", 404);
      const [prior] = await tx.select().from(paymentApproversTable).where(eq(paymentApproversTable.staffId, id));
      if (allowed === !!prior) return;
      if (allowed) await tx.insert(paymentApproversTable).values({ staffId: id }).onConflictDoNothing();
      else await tx.delete(paymentApproversTable).where(eq(paymentApproversTable.staffId, id));
      await audit(tx, allowed ? "grant" : "revoke", "payment_approval", id, { allowed: !!prior }, { allowed }, req.session.staffId);
    });
    res.json({ id, allowed });
  } catch (error) {
    handlePaymentError(error, res);
  }
});

export default router;
