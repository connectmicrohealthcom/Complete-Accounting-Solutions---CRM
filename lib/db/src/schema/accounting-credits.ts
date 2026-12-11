import { integer, numeric, serial, text, uuid } from "drizzle-orm/pg-core";
import { accountingDocumentDraftsTable } from "./accounting-documents";
import { journalEntriesTable, journalLinesTable } from "./accounting";
import { casPrivateSchema } from "./sessions";

export const accountingCreditsTable = casPrivateSchema.table("accounting_credits", {
  id: serial("id").primaryKey(),
  requestKey: uuid("request_key").notNull().unique(),
  documentId: integer("document_id").notNull().references(() => accountingDocumentDraftsTable.id),
  sourceLineId: integer("source_line_id").notNull().references(() => journalLinesTable.id),
  journalEntryId: integer("journal_entry_id").notNull().unique().references(() => journalEntriesTable.id),
  purpose: text("purpose", { enum: ["credit", "write_off", "prepaid_application"] }).notNull().default("credit"),
  amount: numeric("amount", { precision: 18, scale: 2 }).notNull(),
  vat: numeric("vat", { precision: 18, scale: 2 }).notNull(),
  reason: text("reason").notNull(),
  createdBy: integer("created_by").notNull(),
});
