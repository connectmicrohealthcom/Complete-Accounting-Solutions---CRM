import { index, integer, primaryKey } from "drizzle-orm/pg-core";
import { journalEntriesTable, journalLinesTable } from "./accounting";
import { casPrivateSchema } from "./sessions";

export const accountingCardSettlementLinesTable = casPrivateSchema.table("accounting_card_settlement_lines", {
  journalEntryId: integer("journal_entry_id").notNull().references(() => journalEntriesTable.id),
  receiptLineId: integer("receipt_line_id").notNull().references(() => journalLinesTable.id),
}, (table) => [
  primaryKey({ columns: [table.journalEntryId, table.receiptLineId] }),
  index("accounting_card_settlement_receipt_idx").on(table.receiptLineId),
]);
