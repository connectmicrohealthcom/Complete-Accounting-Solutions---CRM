import { Router, type IRouter } from "express";
import { and, eq, inArray } from "drizzle-orm";
import { z } from "zod/v4";
import {
  db, organizationsTable, organizationMembershipsTable, organizationModulesTable,
  organizationFeaturesTable, organizationSettingsAuditTable, organizationServiceCatalogTable, platformModules, organizationRoles,
} from "@workspace/db";
import { requireAuth } from "../middleware/auth";

const router: IRouter = Router();
const path = "/platform/organizations";
router.use(path, requireAuth);

const scope = {
  id: organizationsTable.id,
  slug: organizationsTable.slug,
  name: organizationsTable.name,
  timeZone: organizationsTable.timeZone,
  currency: organizationsTable.currency,
  role: organizationMembershipsTable.role,
};

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

function organizationScope(reader: typeof db | Transaction, staffId: number, slug?: string) {
  return reader.select(scope).from(organizationMembershipsTable)
    .innerJoin(organizationsTable, eq(organizationsTable.id, organizationMembershipsTable.organizationId))
    .where(and(
      eq(organizationMembershipsTable.staffId, staffId),
      eq(organizationMembershipsTable.active, true),
      inArray(organizationMembershipsTable.role, organizationRoles),
      eq(organizationsTable.active, true),
      slug === undefined ? undefined : eq(organizationsTable.slug, slug),
    ));
}

type Role = typeof organizationRoles[number];
const canEdit = (role: Role) => role === "owner" || role === "manager";
const slugFormat = z.string().max(80).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);
const currencies = new Set(Intl.supportedValuesOf("currency"));
const SettingsUpdate = z.strictObject({
  name: z.string().trim().min(1).max(160).optional(),
  currency: z.string().trim().toUpperCase().refine((currency) => currencies.has(currency)).optional(),
  timeZone: z.string().max(100).refine((timeZone) => {
    try { new Intl.DateTimeFormat("en", { timeZone }); return timeZone.length > 0; }
    catch { return false; }
  }).optional(),
}).refine((settings) => Object.keys(settings).length > 0);

router.get(path, async (req, res) => {
  res.json(await organizationScope(db, req.session.staffId!).orderBy(organizationsTable.slug));
});

router.get(`${path}/:slug`, async (req, res) => {
  const slug = slugFormat.safeParse(req.params.slug);
  if (!slug.success) { res.status(404).json({ error: "Organization not found." }); return; }
  const org = await db.transaction(async (tx) => {
    const [current] = await organizationScope(tx, req.session.staffId!, slug.data).for("share");
    if (!current) return null;

    const modules = await tx.select({ module: organizationModulesTable.module }).from(organizationModulesTable)
      .where(and(eq(organizationModulesTable.organizationId, current.id), eq(organizationModulesTable.enabled, true), inArray(organizationModulesTable.module, platformModules)))
      .orderBy(organizationModulesTable.module);
    return { ...current, canEditSettings: canEdit(current.role), modules: modules.map((row) => row.module) };
  });
  if (!org) { res.status(404).json({ error: "Organization not found." }); return; }
  res.json(org);
});

router.get(`${path}/:slug/modules/:module`, async (req, res) => {
  const slug = slugFormat.safeParse(req.params.slug);
  const module = z.enum(platformModules).safeParse(req.params.module);
  if (!slug.success || !module.success) { res.status(404).json({ error: "Organization or module not found." }); return; }
  const result = await db.transaction(async (tx) => {
    const [org] = await organizationScope(tx, req.session.staffId!, slug.data).for("share");
    if (!org) return { status: 404 as const };
    const [enabled] = await tx.select({ module: organizationModulesTable.module }).from(organizationModulesTable)
      .where(and(eq(organizationModulesTable.organizationId, org.id),
        eq(organizationModulesTable.module, module.data), eq(organizationModulesTable.enabled, true))).for("share");
    if (!enabled) return { status: 403 as const };
    const features = await tx.select({ feature: organizationFeaturesTable.feature }).from(organizationFeaturesTable)
      .where(and(eq(organizationFeaturesTable.organizationId, org.id),
        eq(organizationFeaturesTable.module, module.data), eq(organizationFeaturesTable.enabled, true)))
      .orderBy(organizationFeaturesTable.feature);
    return { status: 200 as const, features: features.map((row) => row.feature) };
  });
  if (result.status !== 200) {
    res.status(result.status).json({ error: result.status === 404 ? "Organization not found." : "This module is unavailable for the organization." });
    return;
  }
  res.json({ module: module.data, features: result.features });
});

router.get(`${path}/:slug/service-catalog`, async (req, res) => {
  const slug = slugFormat.safeParse(req.params.slug);
  if (!slug.success) { res.status(404).json({ error: "Organization not found." }); return; }
  const result = await db.transaction(async (tx) => {
    const [org] = await organizationScope(tx, req.session.staffId!, slug.data).for("share");
    if (!org) return { status: 404 as const };
    const [salon] = await tx.select({ enabled: organizationModulesTable.enabled }).from(organizationModulesTable)
      .where(and(eq(organizationModulesTable.organizationId, org.id), eq(organizationModulesTable.module, "salon"))).for("share");
    if (!salon?.enabled) return { status: 403 as const };
    const services = await tx.select({
      id: organizationServiceCatalogTable.id,
      name: organizationServiceCatalogTable.name,
      description: organizationServiceCatalogTable.description,
      categoryName: organizationServiceCatalogTable.categoryName,
      duration: organizationServiceCatalogTable.duration,
      price: organizationServiceCatalogTable.price,
      currency: organizationServiceCatalogTable.currency,
      active: organizationServiceCatalogTable.active,
    }).from(organizationServiceCatalogTable)
      .where(eq(organizationServiceCatalogTable.organizationId, org.id)).orderBy(organizationServiceCatalogTable.name, organizationServiceCatalogTable.id);
    return { status: 200 as const, services };
  });
  if (result.status !== 200) {
    res.status(result.status).json({ error: result.status === 404 ? "Organization not found." : "The salon module is unavailable for this organization." });
    return;
  }
  res.json(result.services);
});

router.patch(`${path}/:slug/settings`, async (req, res) => {
  const slug = slugFormat.safeParse(req.params.slug);
  const settings = SettingsUpdate.safeParse(req.body);
  if (!slug.success) { res.status(404).json({ error: "Organization not found." }); return; }
  if (!settings.success) { res.status(400).json({ error: "Provide a valid name, time zone or currency." }); return; }

  const result = await db.transaction(async (tx) => {
    const staffId = req.session.staffId!;
    const [org] = await organizationScope(tx, staffId, slug.data).for("update");
    if (!org) return { status: 404 as const };
    if (!canEdit(org.role)) return { status: 403 as const };
    const before = { name: org.name, timeZone: org.timeZone, currency: org.currency };
    const after = { ...before, ...settings.data };
    if (before.name !== after.name || before.timeZone !== after.timeZone || before.currency !== after.currency) {
      await tx.update(organizationsTable).set(after).where(eq(organizationsTable.id, org.id));
      await tx.insert(organizationSettingsAuditTable).values({ organizationId: org.id, staffId, before, after });
    }
    return { status: 200 as const, after };
  });
  if (result.status !== 200) {
    res.status(result.status).json({ error: result.status === 404 ? "Organization not found." : "You cannot edit this organization's settings." });
    return;
  }
  res.json(result.after);
});

export default router;
