import { randomUUID } from "node:crypto";
import { Router, type IRouter, type Request, type Response } from "express";
import { and, eq, inArray, sql } from "drizzle-orm";
import {
  accountingPaymentBatchesTable as batches, accountingPaymentsTable as payments, db,
  journalEntriesTable as journals, journalLinesTable as lines,
} from "@workspace/db";
import { assertOpenPeriod, audit, CLOSED_PERIOD_MESSAGE, isCalendarDate, parseLedgerAmount } from "../services/accounting";
import { canApprovePayment, lockPaymentSources, openPaymentBalances, PaymentError, paymentFundsAccounts } from "../services/accounting-payments";
import { formatMoney, moneyLimit } from "../services/document-vat";

const router: IRouter = Router();
const path = "/accounting/payment-batches";

function validId(value: unknown) {
  return typeof value === "number" && Number.isInteger(value) && value > 0 && value <= 2147483647;
}

function handleError(error: unknown, res: Response) {
  if (error instanceof PaymentError) { res.status(error.status).json({ error: error.message }); return; }
  if (error instanceof Error && error.message === "ACCOUNTING_PERIOD_CLOSED") {
    res.status(409).json({ error: CLOSED_PERIOD_MESSAGE }); return;
  }
  throw error;
}

router.post(path, async (req, res) => {
  const { allocations, paymentDate, fundsAccountId, requestKey, confirmed, reference: rawReference } = req.body ?? {};
  const reference = typeof rawReference === "string" ? rawReference.trim() || null : null;
  if (confirmed !== true || !Array.isArray(allocations) || allocations.length < 2 || allocations.length > 20 || !validId(fundsAccountId) ||
      !isCalendarDate(paymentDate) || typeof requestKey !== "string" ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(requestKey) ||
      (rawReference != null && typeof rawReference !== "string") || (reference?.length ?? 0) > 200) {
    res.status(400).json({ error: "Choose the payment account, date and amounts for 2 to 20 different balances." });
    return;
  }

  const selections = new Map<number, bigint>();
  let total = 0n;
  for (const item of allocations) {
    const amount = parseLedgerAmount(item?.amount);
    if (!validId(item?.sourceLineId) || selections.has(item.sourceLineId) || !amount || amount.minorUnits <= 0n) {
      res.status(400).json({ error: "Enter one positive amount for each different balance." }); return;
    }
    selections.set(item.sourceLineId, amount.minorUnits);
    total += amount.minorUnits;
  }
  if (total >= moneyLimit) { res.status(400).json({ error: "The combined amount exceeds the supported range." }); return; }

  const actor = req.session.staffId!;
  try {
    const result = await db.transaction(async (tx) => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(1128354563, hashtext(${requestKey.toLowerCase()}))`);
      const [prior] = await tx.select({ id: batches.id }).from(batches).where(eq(batches.requestKey, requestKey));
      if (prior) {
        const rows = await tx.select().from(payments).where(eq(payments.batchId, prior.id));
        if (rows.length !== selections.size || rows.some((row) => row.recordedBy !== actor || row.fundsAccountId !== fundsAccountId ||
            row.paymentDate !== paymentDate || row.reference !== reference ||
            parseLedgerAmount(row.amount)!.minorUnits !== selections.get(row.sourceLineId))) {
          throw new PaymentError("This request key belongs to a different payment.");
        }
        return { status: 200, id: prior.id };
      }

      const sourceIds = [...selections.keys()];
      await lockPaymentSources(tx, sourceIds);
      const balances = await openPaymentBalances(tx, sourceIds);
      const direction = balances[0]?.accountCode;
      if (balances.length !== selections.size || !direction || balances.some((row) => row.accountCode !== direction)) {
        throw new PaymentError("Select open customer balances or open supplier balances for one payment.");
      }
      const funds = (await paymentFundsAccounts(tx)).find((account) => account.id === fundsAccountId);
      if (!funds || (direction === "2000" && funds.code === "1010")) throw new PaymentError("Choose a valid payment account.", 400);
      for (const balance of balances) {
        if (paymentDate < balance.date || selections.get(balance.id)! > parseLedgerAmount(balance.available)!.minorUnits) {
          throw new PaymentError("Review the amounts available and choose a payment date on or after each posting.");
        }
      }
      await assertOpenPeriod(tx, paymentDate);
      const [batch] = await tx.insert(batches).values({ requestKey }).returning({ id: batches.id });
      const allocations = await tx.insert(payments).values(sourceIds.map((sourceLineId) => ({
        batchId: batch.id, requestKey: randomUUID(), sourceLineId, fundsAccountId, paymentDate,
        amount: formatMoney(selections.get(sourceLineId)!), recordedBy: actor, reference,
      }))).returning();
      await audit(tx, "record", "accounting_payment_batch", batch.id, null, { allocations }, actor);
      return { status: 201, id: batch.id };
    });
    res.status(result.status).json({ id: result.id });
  } catch (error) { handleError(error, res); }
});

async function decide(req: Request, res: Response, action: "approve" | "cancel") {
  const id = Number(req.params.id);
  if (!validId(id)) { res.status(400).json({ error: "Select a valid payment." }); return; }
  const actor = req.session.staffId!;
  try {
    const body = await db.transaction(async (tx) => {
      const [batch] = await tx.select().from(batches).where(eq(batches.id, id)).for("update");
      if (!batch) throw new PaymentError("The payment was not found.", 404);
      const allocations = await tx.select().from(payments).where(eq(payments.batchId, id)).orderBy(payments.id);
      const first = allocations[0];
      if (!first) throw new PaymentError("The payment has no allocations.");
      if ((action === "approve" || first.recordedBy !== actor) && !await canApprovePayment(tx, actor, req.session.role)) {
        throw new PaymentError("You do not have payment approval permission.", 403);
      }
      const status = action === "approve" ? "approved" : "cancelled";
      if (allocations.every((row) => row.status === status)) return { id, status, postingId: batch.postingId };
      if (allocations.some((row) => row.status !== "pending")) throw new PaymentError("Only pending payments can be changed here.");
      const sourceIds = allocations.map((row) => row.sourceLineId);
      await lockPaymentSources(tx, sourceIds);
      let postingId = batch.postingId;
      if (action === "approve") {
        const balances = await openPaymentBalances(tx, sourceIds);
        const directions = new Set(balances.map((item) => item.accountCode));
        if (balances.length !== sourceIds.length || directions.size !== 1) throw new PaymentError("An original balance changed. Review the payment.");
        const customer = balances[0].accountCode === "1100";
        const funds = (await paymentFundsAccounts(tx)).find((account) => account.id === first.fundsAccountId);
        if (!funds || (!customer && funds.code === "1010")) throw new PaymentError("Choose a valid payment account.");
        const sourceLines = await tx.select().from(lines).where(inArray(lines.id, sourceIds));
        const sources = new Map(sourceLines.map((line) => [line.id, line]));
        let total = 0n;
        for (const item of allocations) {
          const balance = balances.find((row) => row.id === item.sourceLineId);
          const amount = parseLedgerAmount(item.amount)!.minorUnits;
          if (!balance || amount > parseLedgerAmount(balance.remaining)!.minorUnits) {
            throw new PaymentError("An original balance changed. Review the payment.");
          }
          total += amount;
        }
        await assertOpenPeriod(tx, first.paymentDate);
        const [journal] = await tx.insert(journals).values({
          entryDate: first.paymentDate, description: `Payment #${id} split over ${allocations.length} balances`,
          source: "payment", referenceType: "accounting_payment_batch", referenceId: id, createdBy: actor,
        }).returning({ id: journals.id });
        postingId = journal.id;
        const totalValue = formatMoney(total);
        await tx.insert(lines).values([
          { journalEntryId: journal.id, accountId: first.fundsAccountId, debit: customer ? totalValue : "0.00",
            credit: customer ? "0.00" : totalValue },
          ...allocations.map((allocation) => {
            const source = sources.get(allocation.sourceLineId)!;
            return { journalEntryId: journal.id, accountId: source.accountId, counterpartyId: source.counterpartyId,
              description: source.description, debit: customer ? "0.00" : allocation.amount, credit: customer ? allocation.amount : "0.00" };
          }),
        ]);
        await tx.update(batches).set({ postingId }).where(and(eq(batches.id, id), sql`${batches.postingId} IS NULL`));
      }
      const approval = action === "approve" ? { approvedBy: actor, approvedAt: new Date() } : {};
      await tx.update(payments).set({ status, ...approval }).where(eq(payments.batchId, id));
      const result = { id, status, postingId };
      await audit(tx, action, "accounting_payment_batch", id, { status: "pending" }, result, actor);
      return result;
    });
    res.json(body);
  } catch (error) { handleError(error, res); }
}

router.post(`${path}/:id/approve`, (req, res) => decide(req, res, "approve"));
router.post(`${path}/:id/cancel`, (req, res) => decide(req, res, "cancel"));

export default router;
