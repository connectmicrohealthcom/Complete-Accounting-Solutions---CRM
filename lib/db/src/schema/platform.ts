import { boolean, foreignKey, index, integer, jsonb, numeric, primaryKey, serial, text, timestamp } from "drizzle-orm/pg-core";
import { casPrivateSchema } from "./sessions";
import { staffTable } from "./staff";
import { servicesTable } from "./services";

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
}, (table) => [index("organization_service_catalog_org_idx").on(table.organizationId, table.id)]);
