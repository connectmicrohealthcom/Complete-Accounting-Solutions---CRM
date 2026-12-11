import { and, eq, inArray } from "drizzle-orm";
import { z } from "zod/v4";
import { db, organizationRoles, organizationsTable, organizationMembershipsTable, organizationModulesTable } from "@workspace/db";

export type PlatformTransaction = Parameters<Parameters<typeof db.transaction>[0]>[0];
type OrganizationRole = typeof organizationRoles[number];

export const organizationSlug = z.string().max(80).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);
export const canManageOrganization = (role: OrganizationRole) => role === "owner" || role === "manager";

export function organizationScope(reader: typeof db | PlatformTransaction, staffId: number, slug?: string) {
  return reader.select({
    id: organizationsTable.id,
    slug: organizationsTable.slug,
    name: organizationsTable.name,
    timeZone: organizationsTable.timeZone,
    currency: organizationsTable.currency,
    role: organizationMembershipsTable.role,
  }).from(organizationMembershipsTable)
    .innerJoin(organizationsTable, eq(organizationsTable.id, organizationMembershipsTable.organizationId))
    .where(and(
      eq(organizationMembershipsTable.staffId, staffId),
      eq(organizationMembershipsTable.active, true),
      inArray(organizationMembershipsTable.role, organizationRoles),
      eq(organizationsTable.active, true),
      slug === undefined ? undefined : eq(organizationsTable.slug, slug),
    ));
}

export async function hasSalonModule(tx: PlatformTransaction, organizationId: number) {
  const [salon] = await tx.select({ enabled: organizationModulesTable.enabled }).from(organizationModulesTable)
    .where(and(eq(organizationModulesTable.organizationId, organizationId), eq(organizationModulesTable.module, "salon"))).for("share");
  return salon?.enabled === true;
}
