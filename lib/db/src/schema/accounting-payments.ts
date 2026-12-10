import { date, index, integer, numeric, serial, text, timestamp, uuid } from "drizzle-orm/pg-core";
import { accountsTable, journalEntriesTable, journalLinesTable } from "./accounting";
import { casPrivateSchema } from "./sessions";
import { staffTable } from "./staff";

export const accountingPaymentBatchesTable = casPrivateSchema.table("accounting_payment_batches", {
  id: serial("id").primaryKey(),
  requestKey: uuid("request_key").notNull().unique(),
  postingId: integer("posting_id").references(() => journalEntriesTable.id).unique(),
});

export const accountingPaymentsTable = casPrivateSchema.table("accounting_payments", {
  id: serial("id").primaryKey(),
  requestKey: uuid("request_key").notNull().unique(),
  batchId: integer("batch_id").references(() => accountingPaymentBatchesTable.id),
  sourceLineId: integer("source_line_id").notNull().references(() => journalLinesTable.id),
  fundsAccountId: integer("funds_account_id").notNull().references(() => accountsTable.id),
  amount: numeric("amount", { precision: 18, scale: 2 }).notNull(),
  paymentDate: date("payment_date").notNull(),
  reference: text("reference"),
  status: text("status", { enum: ["pending", "approved", "cancelled", "reversed"] }).notNull().default("pending"),
  recordedBy: integer("recorded_by").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  approvedBy: integer("approved_by"),
  approvedAt: timestamp("approved_at", { withTimezone: true }),
  postingId: integer("posting_id").references(() => journalEntriesTable.id).unique(),
}, (table) => [index("accounting_payments_source_idx").on(table.sourceLineId), index("accounting_payments_batch_idx").on(table.batchId)]);

export const paymentApproversTable = casPrivateSchema.table("payment_approvers", {
  staffId: integer("staff_id").primaryKey().references(() => staffTable.id, { onDelete: "cascade" }),
});
