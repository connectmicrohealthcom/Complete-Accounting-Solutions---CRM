import { and, eq, inArray, sql } from "drizzle-orm";
import {
  accountingWalletCheckoutsTable, clientsTable, giftCardsTable, productsTable,
  salesTable, saleItemsTable, walletTransactionsTable,
} from "@workspace/db";
import { audit, parseLedgerAmount, type AccountingTransaction } from "./accounting";
import { PaymentError } from "./accounting-payments";
import { formatMoney } from "./document-vat";
import { recordStockMovement } from "./inventory-movements";
import { salonPrepaidEnabled } from "./salon-prepaid";

export async function restoreWalletCheckout(tx: AccountingTransaction, saleId: number, journalId: number, actor: number, date: string, now: Date) {
  if (!salonPrepaidEnabled()) throw new PaymentError("Wallet checkout reversal is unavailable outside accounting test mode.", 404);
  const [sale] = await tx.select().from(salesTable).where(eq(salesTable.id, saleId)).for("update");
  const [checkout] = await tx.select().from(accountingWalletCheckoutsTable).where(and(
    eq(accountingWalletCheckoutsTable.saleId, saleId), eq(accountingWalletCheckoutsTable.journalId, journalId),
  ));
  if (!sale || sale.voidedAt || sale.clientId === null || checkout?.debitId == null) throw new PaymentError("The original wallet checkout details are unavailable.");
  const [debit] = await tx.select().from(walletTransactionsTable).where(eq(walletTransactionsTable.id, checkout.debitId));
  if (!debit || debit.type !== "debit" || debit.referenceType !== "sale" || debit.referenceId !== sale.id ||
      debit.clientId !== sale.clientId || debit.amount !== sale.total) {
    throw new PaymentError("The checkout wallet debit needs review.");
  }

  // Wallet operations serialize on the client before locking gift cards.
  const [client] = await tx.select().from(clientsTable).where(eq(clientsTable.id, sale.clientId)).for("update");
  if (!client) throw new PaymentError("The checkout customer is unavailable.");
  const gifts = checkout.giftDebits.length ? await tx.select().from(giftCardsTable)
    .where(inArray(giftCardsTable.id, checkout.giftDebits.map((gift) => gift.cardId)))
    .orderBy(giftCardsTable.id).for("update") : [];
  for (const debit of checkout.giftDebits) {
    const card = gifts.find((gift) => gift.id === debit.cardId);
    if (!card || card.clientId !== client.id || card.status !== "active" || card.remainingBalance !== debit.faceAfter) {
      throw new PaymentError("A gift card changed after checkout. Reverse newer uses first or review the card if it was closed.");
    }
    await tx.update(giftCardsTable).set({ remainingBalance: debit.faceBefore }).where(eq(giftCardsTable.id, card.id));
  }

  const products = await tx.select().from(saleItemsTable).where(and(
    eq(saleItemsTable.saleId, sale.id), eq(saleItemsTable.type, "product"),
  )).orderBy(saleItemsTable.referenceId);
  for (const product of products) {
    const [updated] = await tx.update(productsTable)
      .set({ stockQuantity: sql`${productsTable.stockQuantity} + ${product.quantity}` })
      .where(eq(productsTable.id, product.referenceId ?? 0)).returning();
    if (!updated) throw new PaymentError("A checkout item is missing from stock. Review stock before reversing this checkout.");
    await recordStockMovement(tx, updated, updated.stockQuantity - product.quantity, {
      reason: "return_to_stock", sourceId: sale.id, actorId: actor, movementDate: date, note: "Wallet checkout reversal",
    });
  }

  const amount = parseLedgerAmount(debit.amount)!.minorUnits;
  const walletBalance = parseLedgerAmount(client.walletBalance)!.minorUnits + amount;
  if (walletBalance > 9_999_999_999n) throw new PaymentError("The restored credit would exceed the wallet balance limit.");
  const balanceAfter = formatMoney(walletBalance);
  await tx.update(clientsTable).set({
    walletBalance: balanceAfter,
    totalSpent: sql`greatest(${clientsTable.totalSpent} - ${debit.amount}::numeric, 0)`,
    visitCount: sql`greatest(${clientsTable.visitCount} - 1, 0)`,
  }).where(eq(clientsTable.id, client.id));
  await tx.insert(walletTransactionsTable).values({
    clientId: client.id, type: "credit", amount: debit.amount, balanceAfter,
    description: `Wallet checkout #${sale.id} reversed`, referenceType: "wallet_reversal", referenceId: debit.id,
  });
  await tx.update(salesTable).set({ voidedAt: now }).where(eq(salesTable.id, sale.id));
  await audit(tx, "reverse", "wallet_checkout", sale.id, { journalId, debitId: debit.id }, { voidedAt: now, balanceAfter }, actor);
}
