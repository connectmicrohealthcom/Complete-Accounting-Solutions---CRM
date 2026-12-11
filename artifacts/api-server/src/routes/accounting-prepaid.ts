import { Router, type IRouter } from "express";
import { and, eq } from "drizzle-orm";
import { accountingPrepaidBalancesTable, clientMembershipsTable, db, giftCardsTable } from "@workspace/db";
import { requireAccountingAccess } from "../services/accounting-access";
import { audit, isCalendarDate } from "../services/accounting";

const router: IRouter = Router();

router.post("/accounting/prepaid/:kind/:id/extend", requireAccountingAccess("extend_prepaid"), async (req, res) => {
  const { kind } = req.params;
  const id = Number(req.params.id);
  const { expiryDate, previousExpiryDate } = req.body ?? {};
  const reason = typeof req.body?.reason === "string" ? req.body.reason.trim() : "";
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Dubai" }).format(new Date());
  if ((kind !== "membership" && kind !== "gift_card") ||
      !Number.isInteger(id) || id < 1 || id > 2147483647 ||
      !isCalendarDate(expiryDate) || !isCalendarDate(previousExpiryDate) ||
      expiryDate <= previousExpiryDate || expiryDate < today || !reason || reason.length > 240) {
    res.status(400).json({ error: "Choose a later expiry date and enter a reason." });
    return;
  }

  const table = kind === "membership" ? clientMembershipsTable : giftCardsTable;
  const result = await db.transaction(async (tx) => {
    const [prior] = await tx.select({
      id: table.id, expiryDate: table.expiryDate, status: table.status,
      remaining: kind === "gift_card" ? giftCardsTable.remainingBalance : clientMembershipsTable.amountPaid,
    }).from(table).where(eq(table.id, id)).for("update");
    if (!prior) return { status: 404, body: { error: "Prepaid record not found." } };
    if (prior.status !== "active" || (kind === "gift_card" && Number(prior.remaining) <= 0)) {
      return { status: 409, body: { error: "Only an eligible membership or gift card with a balance can be extended." } };
    }
    if (prior.expiryDate !== previousExpiryDate) {
      return { status: 409, body: { error: "The expiry date changed. Refresh the record before extending it." } };
    }
    await tx.update(table).set({ expiryDate }).where(eq(table.id, id));
    await tx.update(accountingPrepaidBalancesTable).set({ expiryDate }).where(and(
      eq(accountingPrepaidBalancesTable.kind, kind), eq(accountingPrepaidBalancesTable.operationalSaleId, id),
    ));
    await audit(tx, "extend_expiry", kind, id, { expiryDate: prior.expiryDate }, { expiryDate, reason }, req.session.staffId);
    return { status: 200, body: { id, expiryDate } };
  });
  res.status(result.status).json(result.body);
});

export default router;
