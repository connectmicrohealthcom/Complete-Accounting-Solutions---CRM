import { integer, jsonb } from "drizzle-orm/pg-core";
import { journalEntriesTable } from "./accounting";
import { walletTransactionsTable } from "./gift-cards";
import { salesTable } from "./sales";
import { casPrivateSchema } from "./sessions";

export type CheckoutGiftDebit = { cardId: number; faceBefore: string; faceAfter: string };

export const accountingWalletCheckoutsTable = casPrivateSchema.table("accounting_wallet_checkouts", {
  saleId: integer("sale_id").primaryKey().references(() => salesTable.id, { onDelete: "cascade" }),
  journalId: integer("journal_id").notNull().unique().references(() => journalEntriesTable.id),
  debitId: integer("debit_id").unique().references(() => walletTransactionsTable.id, { onDelete: "set null" }),
  giftDebits: jsonb("gift_debits").$type<CheckoutGiftDebit[]>().notNull(),
});
