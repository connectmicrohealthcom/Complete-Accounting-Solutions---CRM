import { index, integer, jsonb, serial, text, timestamp, uuid } from "drizzle-orm/pg-core";
import { accountingDocumentDraftsTable } from "./accounting-documents";
import { accountingCreditsTable } from "./accounting-credits";
import { casPrivateSchema } from "./sessions";

export type EInvoiceTestPayload = {
  number: string;
  issuedOn: string;
  kind: "invoice" | "credit_note";
  originalInvoiceNumber: string | null;
  currency: "AED";
  seller: { name: string; address: string; testIdentifier: string };
  buyer: { name: string; address: string; testIdentifier: string };
  net: string;
  vat: string;
  gross: string;
  vatCode: string | null;
  reason: string | null;
  lines: Array<{ description: string; enteredAmount: string }>;
};

export const accountingEInvoiceTestsTable = casPrivateSchema.table("accounting_einvoice_tests", {
  id: serial("id").primaryKey(),
  requestKey: uuid("request_key").notNull().unique(),
  documentId: integer("document_id").notNull().references(() => accountingDocumentDraftsTable.id),
  creditId: integer("credit_id").references(() => accountingCreditsTable.id),
  payload: jsonb("payload").$type<EInvoiceTestPayload>().notNull(),
  status: text("status", { enum: ["accepted", "rejected"] }).notNull(),
  outcome: text("outcome", { enum: ["accept", "reject"] }).notNull(),
  reference: text("reference").notNull(),
  message: text("message").notNull(),
  createdBy: integer("created_by").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (table) => [index("accounting_einvoice_test_document_idx").on(table.documentId, table.id)]);
