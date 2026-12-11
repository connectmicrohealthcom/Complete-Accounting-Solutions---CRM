import { boolean, integer, primaryKey, text } from "drizzle-orm/pg-core";
import { casPrivateSchema } from "./sessions";
import { staffTable } from "./staff";

export const accountingCapabilities = [
  "post_documents", "post_credits", "reverse_documents", "opening_balances", "reopen_periods", "manage_vat", "view_audit", "extend_prepaid", "settle_card_payouts", "manage_staff_payables", "manage_prepaid_balances", "manage_internal_stock", "write_off_receivables",
  "close_periods", "manage_bank_matches", "manage_bank_accounts", "record_bank_transactions", "post_manual_journals", "reverse_manual_journals",
] as const;
export const existingManagerCapabilities = [
  "close_periods", "manage_bank_matches", "manage_bank_accounts", "record_bank_transactions", "post_manual_journals", "reverse_manual_journals",
] as const;

export type AccountingCapability = typeof accountingCapabilities[number];

export const accountingAccessTable = casPrivateSchema.table("accounting_access", {
  staffId: integer("staff_id").notNull().references(() => staffTable.id, { onDelete: "cascade" }),
  capability: text("capability", { enum: accountingCapabilities }).notNull(),
  allowed: boolean("allowed").notNull().default(true),
}, (table) => [primaryKey({ columns: [table.staffId, table.capability] })]);
