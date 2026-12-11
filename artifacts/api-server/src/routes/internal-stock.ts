import { Router, type IRouter } from "express";
import { and, desc, eq, lt, sql } from "drizzle-orm";
import { db, internalStockReasons, inventoryMovementsTable as movements, productsTable } from "@workspace/db";
import { isCalendarDate } from "../services/accounting";
import { requireAccountingAccess } from "../services/accounting-access";
import { inventoryDate, recordStockMovement } from "../services/inventory-movements";

const router: IRouter = Router();
const path = "/products/:id/internal-stock";
const postgresIntMax = 2147483647;
const stockAccess = requireAccountingAccess("manage_internal_stock");

function parseId(value: unknown) {
  if (typeof value !== "string" || !/^\d+$/.test(value)) return null;
  const id = Number(value);
  return id > 0 && id <= postgresIntMax ? id : null;
}

router.get(path, stockAccess, async (req, res) => {
  const id = parseId(req.params.id);
  const before = req.query.before === undefined ? undefined : parseId(req.query.before);
  if (!id || before === null) { res.status(400).json({ error: "Choose a valid product." }); return; }
  const [product] = await db.select({ id: productsTable.id, name: productsTable.name, stockQuantity: productsTable.stockQuantity })
    .from(productsTable).where(eq(productsTable.id, id));
  if (!product) { res.status(404).json({ error: "Product not found." }); return; }
  const rows = await db.select({
    id: movements.id, date: movements.movementDate, reason: movements.reason, note: movements.note,
    before: movements.quantityBefore, after: movements.quantityAfter, sourceId: movements.sourceId,
  }).from(movements).where(and(eq(movements.productId, id), before ? lt(movements.id, before) : undefined))
    .orderBy(desc(movements.id)).limit(51);
  res.json({ product, movements: rows.slice(0, 50), next: rows.length > 50 ? rows[49].id : null });
});

router.post(path, stockAccess, async (req, res) => {
  const id = parseId(req.params.id);
  const { reason, quantity, requestKey, date } = req.body ?? {};
  const note = typeof req.body?.note === "string" ? req.body.note.trim() : "";
  if (!id || !internalStockReasons.includes(reason) || !Number.isInteger(quantity) ||
      quantity < (reason === "stocktake" ? 0 : 1) || quantity > postgresIntMax ||
      !isCalendarDate(date) || date > inventoryDate() || !note || note.length > 180 ||
      typeof requestKey !== "string" ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(requestKey)) {
    res.status(400).json({ error: "Enter the quantity, reason, date and a reference or note." }); return;
  }

  const result = await db.transaction(async (tx) => {
    const [current] = await tx.select().from(productsTable).where(eq(productsTable.id, id)).for("update");
    if (!current) return { status: 404, body: { error: "Product not found." } };
    await tx.execute(sql`SELECT pg_advisory_xact_lock(1128354568, hashtext(${requestKey.toLowerCase()}))`);
    const [prior] = await tx.select().from(movements).where(eq(movements.requestKey, requestKey));
    if (prior) {
      if (prior.productId === id && prior.actorId === req.session.staffId && prior.reason === reason &&
          prior.movementDate === date && prior.requestedQuantity === quantity && prior.note === note) {
        return { status: 200, body: { productId: id, stockQuantity: current.stockQuantity } };
      }
      return { status: 409, body: { error: "This request key belongs to a different stock movement." } };
    }
    const increase = reason === "receive" || reason === "return_to_stock";
    const stockQuantity = reason === "stocktake" ? quantity
      : current.stockQuantity + (increase ? quantity : -quantity);
    if (stockQuantity < 0 || stockQuantity > postgresIntMax) {
      return { status: 409, body: { error: "This change exceeds the available stock or supported quantity." } };
    }
    const [updated] = await tx.update(productsTable).set({ stockQuantity }).where(eq(productsTable.id, id)).returning();
    await recordStockMovement(tx, updated, current.stockQuantity, {
      reason, movementDate: date, requestedQuantity: quantity, note, requestKey, actorId: req.session.staffId,
    });
    return { status: 201, body: { productId: id, stockQuantity } };
  });
  res.status(result.status).json(result.body);
});

export default router;
