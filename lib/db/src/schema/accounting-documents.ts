import { boolean, date, integer, jsonb, numeric, serial, text, timestamp, uuid } from "drizzle-orm/pg-core";
import { counterpartiesTable, journalEntriesTable, taxCodesTable } from "./accounting";
import { casPrivateSchema } from "./sessions";

export const accountingDocumentDraftsTable = casPrivateSchema.table("accounting_document_drafts", {
  id: serial("id").primaryKey(),
  requestKey: uuid("request_key").notNull().unique(),
  kind: text("kind", { enum: ["customer_invoice", "supplier_bill"] }).notNull(),
  heading: text("heading").notNull(),
  partyName: text("party_name").notNull(),
  counterpartyId: integer("counterparty_id").references(() => counterpartiesTable.id),
  reference: text("reference"),
  documentDate: date("document_date").notNull(),
  dueDate: date("due_date"),
  lines: jsonb("lines").$type<Array<{ description: string; amount: string }>>().notNull(),
  subtotal: numeric("subtotal", { precision: 18, scale: 2 }).notNull(),
  taxCodeId: integer("tax_code_id").references(() => taxCodesTable.id),
  taxMode: text("tax_mode", { enum: ["exclusive", "inclusive"] }).notNull().default("exclusive"),
  roundVat: boolean("round_vat").notNull().default(false),
  totals: jsonb("totals").$type<{
    net: string; vat: string; total: string; rate: string; code: string | null; requiresRounding: boolean;
  }>(),
  journalEntryId: integer("journal_entry_id").unique().references(() => journalEntriesTable.id),
  version: integer("version").notNull().default(1),
  createdBy: integer("created_by").notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});
