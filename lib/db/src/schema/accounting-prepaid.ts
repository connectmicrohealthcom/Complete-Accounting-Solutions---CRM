import { date, index, integer, jsonb, numeric, serial, text, unique, uuid } from "drizzle-orm/pg-core";
import { accountsTable, counterpartiesTable, journalEntriesTable } from "./accounting";
import { casPrivateSchema } from "./sessions";

export const prepaidKinds = ["deposit", "gift_card", "wallet", "package", "membership"] as const;
export const prepaidMovements = ["use", "refund", "expiry", "apply"] as const;

export const accountingPrepaidBalancesTable = casPrivateSchema.table("accounting_prepaid_balances", {
  id: serial("id").primaryKey(),
  kind: text("kind", { enum: prepaidKinds }).notNull(),
  reference: text("reference").notNull(),
  customerName: text("customer_name").notNull(),
  operationalSaleId: integer("operational_sale_id"),
  serviceLimits: jsonb("service_limits").$type<Array<{ serviceId: number; quantity: number }>>(),
  counterpartyId: integer("counterparty_id").references(() => counterpartiesTable.id),
  originalAmount: numeric("original_amount", { precision: 18, scale: 2 }).notNull(),
  liabilityAccountId: integer("liability_account_id").notNull().references(() => accountsTable.id),
  journalEntryId: integer("journal_entry_id").notNull().unique().references(() => journalEntriesTable.id),
  expiryDate: date("expiry_date"),
}, (table) => [unique().on(table.kind, table.reference), unique().on(table.kind, table.operationalSaleId)]);

export const accountingPrepaidMovementsTable = casPrivateSchema.table("accounting_prepaid_movements", {
  id: serial("id").primaryKey(),
  requestKey: uuid("request_key").notNull().unique(),
  balanceId: integer("balance_id").notNull().references(() => accountingPrepaidBalancesTable.id),
  movement: text("movement", { enum: prepaidMovements }).notNull(),
  amount: numeric("amount", { precision: 18, scale: 2 }).notNull(),
  journalEntryId: integer("journal_entry_id").notNull().references(() => journalEntriesTable.id),
}, (table) => [index("accounting_prepaid_movement_balance_idx").on(table.balanceId), index("accounting_prepaid_movement_journal_idx").on(table.journalEntryId)]);
