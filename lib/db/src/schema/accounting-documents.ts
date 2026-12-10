import { date, integer, jsonb, numeric, serial, text, timestamp, uuid } from "drizzle-orm/pg-core";
import { casPrivateSchema } from "./sessions";

export const accountingDocumentDraftsTable = casPrivateSchema.table("accounting_document_drafts", {
  id: serial("id").primaryKey(),
  requestKey: uuid("request_key").notNull().unique(),
  kind: text("kind", { enum: ["customer_invoice", "supplier_bill"] }).notNull(),
  heading: text("heading").notNull(),
  partyName: text("party_name").notNull(),
  reference: text("reference"),
  documentDate: date("document_date").notNull(),
  dueDate: date("due_date"),
  lines: jsonb("lines").$type<Array<{ description: string; amount: string }>>().notNull(),
  subtotal: numeric("subtotal", { precision: 18, scale: 2 }).notNull(),
  version: integer("version").notNull().default(1),
  createdBy: integer("created_by").notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});
