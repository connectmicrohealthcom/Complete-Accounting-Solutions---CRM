import { sql } from "drizzle-orm";
import { boolean, check, date, foreignKey, index, integer, jsonb, numeric, primaryKey, serial, text, timestamp, unique, uuid } from "drizzle-orm/pg-core";
import { casPrivateSchema } from "./sessions";
import { staffTable } from "./staff";
import { servicesTable } from "./services";
import { appointmentPaymentStatusEnum, appointmentStatusEnum, bookingSourceEnum } from "./appointments";

export const organizationRoles = ["owner", "manager", "member"] as const;
export const platformModules = ["salon", "accounting", "crm"] as const;

export const organizationsTable = casPrivateSchema.table("organizations", {
  id: serial("id").primaryKey(),
  slug: text("slug").notNull().unique(),
  name: text("name").notNull(),
  timeZone: text("time_zone").notNull().default("Asia/Dubai"),
  currency: text("currency").notNull().default("AED"),
  active: boolean("active").notNull().default(true),
});

export const organizationMembershipsTable = casPrivateSchema.table("organization_memberships", {
  organizationId: integer("organization_id").notNull().references(() => organizationsTable.id, { onDelete: "cascade" }),
  staffId: integer("staff_id").notNull().references(() => staffTable.id, { onDelete: "cascade" }),
  role: text("role", { enum: organizationRoles }).notNull(),
  active: boolean("active").notNull().default(true),
}, (table) => [
  primaryKey({ columns: [table.organizationId, table.staffId] }),
  index("organization_memberships_staff_idx").on(table.staffId),
]);

export const organizationModulesTable = casPrivateSchema.table("organization_modules", {
  organizationId: integer("organization_id").notNull().references(() => organizationsTable.id, { onDelete: "cascade" }),
  module: text("module", { enum: platformModules }).notNull(),
  enabled: boolean("enabled").notNull().default(false),
}, (table) => [primaryKey({ columns: [table.organizationId, table.module] })]);

export const organizationFeaturesTable = casPrivateSchema.table("organization_features", {
  organizationId: integer("organization_id").notNull(),
  module: text("module", { enum: platformModules }).notNull(),
  feature: text("feature").notNull(),
  enabled: boolean("enabled").notNull().default(false),
}, (table) => [
  primaryKey({ columns: [table.organizationId, table.module, table.feature] }),
  foreignKey({
    name: "organization_features_module_fk",
    columns: [table.organizationId, table.module],
    foreignColumns: [organizationModulesTable.organizationId, organizationModulesTable.module],
  }).onDelete("cascade"),
]);

type Settings = Pick<typeof organizationsTable.$inferSelect, "name" | "timeZone" | "currency">;

export const organizationSettingsAuditTable = casPrivateSchema.table("organization_settings_audit", {
  id: serial("id").primaryKey(),
  organizationId: integer("organization_id").notNull().references(() => organizationsTable.id),
  staffId: integer("staff_id").references(() => staffTable.id, { onDelete: "set null" }),
  before: jsonb("before_data").$type<Settings>().notNull(),
  after: jsonb("after_data").$type<Settings>().notNull(),
  recordedAt: timestamp("recorded_at", { withTimezone: true }).defaultNow().notNull(),
});

export const organizationServiceCatalogTable = casPrivateSchema.table("organization_service_catalog", {
  id: serial("id").primaryKey(),
  organizationId: integer("organization_id").notNull().references(() => organizationsTable.id),
  sourceServiceId: integer("source_service_id").unique().references(() => servicesTable.id, { onDelete: "set null" }),
  name: text("name").notNull(),
  description: text("description"),
  categoryName: text("category_name"),
  duration: integer("duration").notNull(),
  price: numeric("price", { precision: 10, scale: 2 }).notNull(),
  currency: text("currency").notNull(),
  active: boolean("active").notNull(),
}, (table) => [unique("organization_service_catalog_org_id_unique").on(table.organizationId, table.id)]);

export const organizationBookingsTable = casPrivateSchema.table("organization_bookings", {
  id: serial("id").primaryKey(),
  organizationId: integer("organization_id").notNull(),
  serviceId: integer("service_id").notNull(),
  staffId: integer("staff_id").notNull(),
  requestKey: uuid("request_key").notNull(),
  sourceAppointmentId: integer("source_appointment_id").unique(),
  sourceStatus: text("source_status", { enum: appointmentStatusEnum.enumValues }),
  sourceChannel: text("source_channel", { enum: bookingSourceEnum.enumValues }),
  sourcePaymentStatus: text("source_payment_status", { enum: appointmentPaymentStatusEnum.enumValues }),
  customerName: text("customer_name").notNull(),
  serviceName: text("service_name").notNull(),
  price: numeric("price", { precision: 10, scale: 2 }).notNull(),
  currency: text("currency").notNull(),
  startsAt: timestamp("starts_at", { withTimezone: true }).notNull(),
  endsAt: timestamp("ends_at", { withTimezone: true }).notNull(),
  createdBy: integer("created_by").references(() => staffTable.id, { onDelete: "set null" }),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  cancelledBy: integer("cancelled_by").references(() => staffTable.id, { onDelete: "set null" }),
  cancelledAt: timestamp("cancelled_at", { withTimezone: true }),
}, (table) => [
  foreignKey({
    name: "organization_bookings_service_fk",
    columns: [table.organizationId, table.serviceId],
    foreignColumns: [organizationServiceCatalogTable.organizationId, organizationServiceCatalogTable.id],
  }),
  foreignKey({
    name: "organization_bookings_staff_fk",
    columns: [table.organizationId, table.staffId],
    foreignColumns: [organizationMembershipsTable.organizationId, organizationMembershipsTable.staffId],
  }),
  unique("organization_bookings_org_id_unique").on(table.organizationId, table.id),
  unique("organization_bookings_request_unique").on(table.organizationId, table.requestKey),
  index("organization_bookings_staff_start_idx").on(table.organizationId, table.staffId, table.startsAt),
  index("organization_bookings_start_idx").on(table.organizationId, table.startsAt),
  check("organization_bookings_valid_time", sql`${table.endsAt} > ${table.startsAt}`),
  check("organization_bookings_source_pair", sql`(${table.sourceAppointmentId} IS NULL) = (${table.sourceStatus} IS NULL)`),
]);

export type BookingLedgerLine = {
  accountCode: string;
  accountName: string;
  debit: string;
  credit: string;
  taxCode: string | null;
};

export const organizationBookingLedgerTable = casPrivateSchema.table("organization_booking_ledger", {
  id: serial("id").primaryKey(),
  organizationId: integer("organization_id").notNull(),
  bookingId: integer("booking_id").notNull(),
  sourceJournalId: integer("source_journal_id").notNull().unique(),
  reversesSourceJournalId: integer("reverses_source_journal_id"),
  entryDate: date("entry_date").notNull(),
  kind: text("kind", { enum: ["sale", "deposit", "deposit_refund", "deposit_expiry", "reversal"] }).notNull(),
  status: text("status", { enum: ["posted", "reversed"] }).notNull(),
  lines: jsonb("lines").$type<BookingLedgerLine[]>().notNull(),
}, (table) => [
  foreignKey({
    name: "organization_booking_ledger_booking_fk",
    columns: [table.organizationId, table.bookingId],
    foreignColumns: [organizationBookingsTable.organizationId, organizationBookingsTable.id],
  }),
  index("organization_booking_ledger_booking_idx").on(table.organizationId, table.bookingId),
]);
