import { boolean, integer, text, uuid } from "drizzle-orm/pg-core";
import { counterpartiesTable, taxCodesTable } from "./accounting";
import { casPrivateSchema } from "./sessions";

export const accountingPartyVatTable = casPrivateSchema.table("accounting_party_vat", {
  counterpartyId: integer("counterparty_id").primaryKey().references(() => counterpartiesTable.id, { onDelete: "cascade" }),
  requestKey: uuid("request_key").unique(),
  taxCodeId: integer("tax_code_id").references(() => taxCodesTable.id),
  taxMode: text("tax_mode", { enum: ["exclusive", "inclusive"] }).notNull().default("exclusive"),
  roundVat: boolean("round_vat").notNull().default(false),
});
