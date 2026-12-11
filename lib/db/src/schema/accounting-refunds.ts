import { index, integer, numeric, serial, text, uuid } from "drizzle-orm/pg-core";
import { accountsTable, journalEntriesTable } from "./accounting";
import { accountingPaymentsTable } from "./accounting-payments";
import { casPrivateSchema } from "./sessions";

export const accountingRefundsTable = casPrivateSchema.table("accounting_refunds", {
  id: serial("id").primaryKey(),
  requestKey: uuid("request_key").notNull().unique(),
  paymentId: integer("payment_id").notNull().references(() => accountingPaymentsTable.id),
  fundsAccountId: integer("funds_account_id").notNull().references(() => accountsTable.id),
  journalEntryId: integer("journal_entry_id").notNull().unique().references(() => journalEntriesTable.id),
  amount: numeric("amount", { precision: 18, scale: 2 }).notNull(),
  reason: text("reason").notNull(),
  reference: text("reference"),
  createdBy: integer("created_by").notNull(),
}, (table) => [index("accounting_refunds_payment_idx").on(table.paymentId)]);
