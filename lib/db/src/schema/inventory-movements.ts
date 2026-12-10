import { date, index, integer, serial, text, timestamp, uuid } from "drizzle-orm/pg-core";
import { productsTable } from "./inventory";
import { casPrivateSchema } from "./sessions";

export const internalStockReasons = ["receive", "service_use", "return_to_stock", "supplier_return", "damage", "shortage", "stocktake"] as const;
const stockReasons = [...internalStockReasons, "opening", "quantity_edit", "legacy_adjustment", "sale"] as const;

export const inventoryMovementsTable = casPrivateSchema.table("inventory_movements", {
  id: serial("id").primaryKey(),
  productId: integer("product_id").references(() => productsTable.id, { onDelete: "set null" }),
  productName: text("product_name").notNull(),
  movementDate: date("movement_date").notNull(),
  reason: text("reason", { enum: stockReasons }).notNull(),
  note: text("note"),
  quantityBefore: integer("quantity_before").notNull(),
  quantityAfter: integer("quantity_after").notNull(),
  requestedQuantity: integer("requested_quantity"),
  sourceId: integer("source_id"),
  requestKey: uuid("request_key").unique(),
  actorId: integer("actor_id"),
  recordedAt: timestamp("recorded_at", { withTimezone: true }).notNull().defaultNow(),
}, (table) => [index("inventory_movements_product_idx").on(table.productId, table.id)]);
