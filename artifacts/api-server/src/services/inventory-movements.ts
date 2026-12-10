import { inventoryMovementsTable, type Product } from "@workspace/db";
import type { AccountingTransaction } from "./accounting";

export function inventoryDate() {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Dubai" }).format(new Date());
}

export async function recordStockMovement(tx: AccountingTransaction, product: Pick<Product, "id" | "name" | "stockQuantity">,
  quantityBefore: number, detail: Pick<typeof inventoryMovementsTable.$inferInsert, "reason" | "actorId" | "requestKey" |
    "note" | "requestedQuantity" | "sourceId"> & { movementDate?: string }) {
  if (quantityBefore === product.stockQuantity && detail.reason !== "stocktake") return;
  await tx.insert(inventoryMovementsTable).values({
    ...detail,
    productId: product.id,
    productName: product.name,
    movementDate: detail.movementDate ?? inventoryDate(),
    quantityBefore,
    quantityAfter: product.stockQuantity,
  });
}
