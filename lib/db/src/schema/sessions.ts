import { index, json, pgSchema, timestamp, varchar } from "drizzle-orm/pg-core";

export const casPrivateSchema = pgSchema("cas_private");

export const sessionsTable = casPrivateSchema.table(
  "sessions",
  {
    sid: varchar("sid").primaryKey(),
    sess: json("sess").notNull(),
    expire: timestamp("expire", { precision: 6 }).notNull(),
  },
  (table) => [index("sessions_expire_idx").on(table.expire)],
);
