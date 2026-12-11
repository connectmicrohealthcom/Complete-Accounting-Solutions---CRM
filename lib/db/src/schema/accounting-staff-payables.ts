import { date, index, integer, numeric, serial, text, uuid } from "drizzle-orm/pg-core";
import { journalEntriesTable } from "./accounting";
import { casPrivateSchema } from "./sessions";
import { wagePaymentsTable } from "./staff-financials";
import { staffTable } from "./staff";
import { tipsTable } from "./tips";

export const accountingStaffPayablesTable = casPrivateSchema.table("accounting_staff_payables", {
  id: serial("id").primaryKey(),
  requestKey: uuid("request_key").notNull().unique(),
  staffId: integer("staff_id").notNull().references(() => staffTable.id),
  kind: text("kind", { enum: ["tip", "commission"] }).notNull(),
  tipId: integer("tip_id").references(() => tipsTable.id),
  amount: numeric("amount", { precision: 18, scale: 2 }).notNull(),
  periodFrom: date("period_from").notNull(),
  periodTo: date("period_to").notNull(),
  journalEntryId: integer("journal_entry_id").notNull().unique().references(() => journalEntriesTable.id),
  payoutJournalId: integer("payout_journal_id").references(() => journalEntriesTable.id),
}, (table) => [index("accounting_staff_payables_staff_idx").on(table.staffId)]);

export const accountingStaffPayoutsTable = casPrivateSchema.table("accounting_staff_payouts", {
  id: serial("id").primaryKey(),
  requestKey: uuid("request_key").notNull().unique(),
  staffId: integer("staff_id").notNull().references(() => staffTable.id),
  journalEntryId: integer("journal_entry_id").notNull().unique().references(() => journalEntriesTable.id),
  wagePaymentId: integer("wage_payment_id").references(() => wagePaymentsTable.id),
  payableIds: integer("payable_ids").array().notNull(),
  salary: numeric("salary", { precision: 10, scale: 2 }).notNull(),
});
