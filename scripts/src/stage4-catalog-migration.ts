import { and, eq, inArray } from "drizzle-orm";
import {
  db, organizationsTable, organizationModulesTable, organizationServiceCatalogTable,
  serviceCategoriesTable, servicesTable,
} from "@workspace/db";

const legacyCurrency = "AED";

export async function rehearseServiceCatalogTransfer(input: {
  organizationSlug: string;
  serviceIds: number[];
  mode: "preview" | "apply";
}) {
  if (process.env.NODE_ENV !== "test" && process.env.NODE_ENV !== "development") {
    throw new Error("Catalog transfer rehearsal requires a test or development environment.");
  }
  const ids = [...new Set(input.serviceIds)].sort((left, right) => left - right);
  if (!ids.length || ids.length !== input.serviceIds.length || ids.length > 500 ||
      ids.some((id) => !Number.isInteger(id) || id <= 0 || id > 2147483647)) {
    throw new Error("Provide between 1 and 500 distinct legacy service IDs.");
  }

  return db.transaction(async (tx) => {
    const [organization] = await tx.select().from(organizationsTable)
      .where(and(eq(organizationsTable.slug, input.organizationSlug), eq(organizationsTable.active, true))).for("share");
    if (!organization) throw new Error("The target organization is unavailable.");
    if (organization.currency !== legacyCurrency) throw new Error("The target organization must use AED for legacy service prices.");

    const [module] = await tx.select().from(organizationModulesTable)
      .where(and(eq(organizationModulesTable.organizationId, organization.id), eq(organizationModulesTable.module, "salon"))).for("share");
    if (!module?.enabled) throw new Error("The target organization does not have the salon module enabled.");

    const source = await tx.select({
      id: servicesTable.id, name: servicesTable.name, description: servicesTable.description,
      categoryName: serviceCategoriesTable.name, duration: servicesTable.duration, price: servicesTable.price, active: servicesTable.isActive,
    }).from(servicesTable).leftJoin(serviceCategoriesTable, eq(serviceCategoriesTable.id, servicesTable.categoryId))
      .where(inArray(servicesTable.id, ids)).orderBy(servicesTable.id).for(input.mode === "apply" ? "update" : "share", { of: servicesTable });

    const assigned = await tx.select({
      id: organizationServiceCatalogTable.sourceServiceId, organizationId: organizationServiceCatalogTable.organizationId,
    }).from(organizationServiceCatalogTable).where(inArray(organizationServiceCatalogTable.sourceServiceId, ids));
    const assignedById = new Map(assigned.map((row) => [row.id, row.organizationId]));
    const available = new Set(source.map((row) => row.id));
    const missing = ids.filter((id) => !available.has(id));
    const assignedElsewhere = ids.filter((id) => assignedById.has(id) && assignedById.get(id) !== organization.id);
    const alreadyImported = ids.filter((id) => assignedById.get(id) === organization.id);
    const ready = source.filter((row) => !assignedById.has(row.id));
    if (input.mode === "apply" && (missing.length || assignedElsewhere.length)) {
      throw new Error("Resolve all missing or already assigned services before importing this batch.");
    }
    if (input.mode === "apply" && ready.length) {
      await tx.insert(organizationServiceCatalogTable).values(ready.map(({ id, ...service }) => ({
        ...service, organizationId: organization.id, sourceServiceId: id, currency: legacyCurrency,
      })));
    }
    return {
      organization: organization.slug, missing, assignedElsewhere, alreadyImported,
      ready: input.mode === "preview" ? ready.map((row) => row.id) : [],
      imported: input.mode === "apply" ? ready.map((row) => row.id) : [],
    };
  });
}
