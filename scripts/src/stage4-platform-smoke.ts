import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import bcrypt from "bcryptjs";
import { and, eq } from "drizzle-orm";
import {
  db, pool, staffTable, organizationsTable, organizationMembershipsTable,
  organizationModulesTable, organizationFeaturesTable, organizationSettingsAuditTable,
  organizationServiceCatalogTable, serviceCategoriesTable, servicesTable,
} from "@workspace/db";
import { rehearseServiceCatalogTransfer } from "./stage4-catalog-migration";

const base = process.env.SMOKE_BASE_URL ?? "http://127.0.0.1:5001";
const root = "/api/platform/organizations";

function request(path: string, cookie?: string, method = "GET", body?: object) {
  return fetch(base + path, {
    method,
    headers: { "Content-Type": "application/json", ...(cookie ? { Cookie: cookie } : {}) },
    body: body && JSON.stringify(body),
  });
}

async function expectStatus<T = unknown>(response: Response, expected: number) {
  const payload = await response.json();
  assert.equal(response.status, expected, JSON.stringify(payload));
  return payload as T;
}

async function main() {
  const suffix = randomUUID().slice(0, 12);
  const password = randomUUID();
  const passwordHash = await bcrypt.hash(password, 10);
  const [first, second] = await db.insert(staffTable).values([
    { name: "Stage 4 workspace owner", email: `stage4-owner-${suffix}@example.test`, passwordHash, role: "stylist" },
    { name: "Stage 4 staff administrator", email: `stage4-admin-${suffix}@example.test`, passwordHash, role: "admin" },
  ]).returning();
  const [alpha, beta, inactive] = await db.insert(organizationsTable).values([
    { slug: `alpha-${suffix}`, name: "Sandbox Alpha" },
    { slug: `beta-${suffix}`, name: "Sandbox Beta", currency: "USD", timeZone: "America/New_York" },
    { slug: `inactive-${suffix}`, name: "Inactive workspace", active: false },
  ]).returning();
  await db.insert(organizationMembershipsTable).values([
    { organizationId: alpha.id, staffId: first.id, role: "owner" },
    { organizationId: beta.id, staffId: first.id, role: "member" },
    { organizationId: beta.id, staffId: second.id, role: "manager" },
    { organizationId: inactive.id, staffId: first.id, role: "owner" },
  ]);
  await db.insert(organizationModulesTable).values([
    { organizationId: alpha.id, module: "salon", enabled: true },
    { organizationId: alpha.id, module: "accounting", enabled: true },
    { organizationId: beta.id, module: "salon", enabled: true },
    { organizationId: beta.id, module: "accounting", enabled: false },
  ]);
  await db.insert(organizationFeaturesTable).values([
    { organizationId: alpha.id, module: "salon", feature: "gift_cards", enabled: true },
    { organizationId: beta.id, module: "salon", feature: "online_booking", enabled: true },
    { organizationId: beta.id, module: "salon", feature: "gift_cards", enabled: false },
    { organizationId: beta.id, module: "accounting", feature: "vat_reports", enabled: true },
  ]);

  async function login(email: string) {
    const response = await request("/api/auth/login", undefined, "POST", { email, password });
    const cookie = response.headers.get("set-cookie")?.split(";")[0];
    await expectStatus(response, 200);
    assert.ok(cookie);
    return cookie;
  }
  const owner = await login(first.email);
  const admin = await login(second.email);
  const alphaPath = `${root}/${alpha.slug}`;
  const betaPath = `${root}/${beta.slug}`;

  await expectStatus(await request(root), 401);
  const visible = await expectStatus<Array<{ slug: string }>>(await request(root, owner), 200);
  assert.deepEqual(visible.map((row) => row.slug), [alpha.slug, beta.slug]);
  await expectStatus(await request(`${root}/${inactive.slug}`, owner), 404);
  await expectStatus(await request(alphaPath, admin), 404);
  await expectStatus(await request(`${alphaPath}/modules/salon`, admin), 404);
  await expectStatus(await request(`${alphaPath}/settings`, admin, "PATCH", { name: "Wrong organization" }), 404);

  const profile = await expectStatus<{ modules: string[]; canEditSettings: boolean }>(await request(alphaPath, owner), 200);
  assert.deepEqual(profile.modules, ["accounting", "salon"]);
  assert.equal(profile.canEditSettings, true);
  const alphaSalon = await expectStatus<{ features: string[] }>(await request(`${alphaPath}/modules/salon`, owner), 200);
  const betaSalon = await expectStatus<{ features: string[] }>(await request(`${betaPath}/modules/salon`, owner), 200);
  assert.deepEqual(alphaSalon.features, ["gift_cards"]);
  assert.deepEqual(betaSalon.features, ["online_booking"]);
  await expectStatus(await request(`${betaPath}/modules/accounting`, owner), 403);
  await expectStatus(await request(`${alphaPath}/modules/crm`, owner), 403);
  await expectStatus(await request(`${betaPath}/settings`, owner, "PATCH", { name: "Denied" }), 403);
  await expectStatus(await request(`${alphaPath}/settings`, owner, "PATCH", { timeZone: "Not/A/TimeZone" }), 400);
  await expectStatus(await request(`${alphaPath}/settings`, owner, "PATCH", { currency: "ZZZ" }), 400);

  const settings = { name: "Renamed Alpha", timeZone: "Asia/Dubai", currency: "AED" };
  assert.deepEqual(await expectStatus(await request(`${alphaPath}/settings`, owner, "PATCH", settings), 200), settings);
  await expectStatus(await request(`${alphaPath}/settings`, owner, "PATCH", settings), 200);
  const unchanged = await expectStatus<{ name: string }>(await request(betaPath, admin), 200);
  assert.equal(unchanged.name, beta.name);
  await expectStatus(await request(`${betaPath}/settings`, admin, "PATCH", { name: "Renamed Beta" }), 200);
  const updates = await db.select().from(organizationSettingsAuditTable).where(eq(organizationSettingsAuditTable.organizationId, alpha.id));
  assert.equal(updates.length, 1);
  assert.equal(updates[0].staffId, first.id);
  assert.equal(updates[0].before.name, alpha.name);
  assert.deepEqual(updates[0].after, settings);

  const catalog = "/service-catalog";
  const [category] = await db.insert(serviceCategoriesTable).values({ name: "Stage 4 test category" }).returning();
  const [firstService, secondService, thirdService] = await db.insert(servicesTable).values([
    { name: "Alpha service fixture", duration: 25, price: "15.25", categoryId: category.id },
    { name: "Beta service fixture", duration: 40, price: "32.60", isActive: false },
    { name: "Unassigned service fixture", duration: 20, price: "18.00" },
  ]).returning();
  const alphaTransfer = { organizationSlug: alpha.slug, serviceIds: [firstService.id] };
  const betaTransfer = { organizationSlug: beta.slug, serviceIds: [secondService.id] };
  assert.deepEqual(await expectStatus(await request(alphaPath + catalog, owner), 200), []);
  await expectStatus(await request(alphaPath + catalog, admin), 404);
  await assert.rejects(rehearseServiceCatalogTransfer({ ...betaTransfer, mode: "preview" }), /must use AED/);
  assert.deepEqual((await rehearseServiceCatalogTransfer({ ...alphaTransfer, mode: "preview" })).ready, [firstService.id]);
  assert.deepEqual(await expectStatus(await request(alphaPath + catalog, owner), 200), []);

  const retries = await Promise.all(Array.from({ length: 2 }, () => rehearseServiceCatalogTransfer({ ...alphaTransfer, mode: "apply" })));
  assert.deepEqual(retries.flatMap((result) => result.imported), [firstService.id]);
  assert.deepEqual(retries.flatMap((result) => result.alreadyImported), [firstService.id]);
  await expectStatus(await request(`${betaPath}/settings`, admin, "PATCH", { currency: "AED" }), 200);
  const conflict = { organizationSlug: beta.slug, serviceIds: [firstService.id, thirdService.id] };
  assert.deepEqual((await rehearseServiceCatalogTransfer({ ...conflict, mode: "preview" })).assignedElsewhere, [firstService.id]);
  await assert.rejects(rehearseServiceCatalogTransfer({ ...conflict, mode: "apply" }), /already assigned/);
  await assert.rejects(rehearseServiceCatalogTransfer({
    organizationSlug: beta.slug, serviceIds: [thirdService.id, 2147483647], mode: "apply",
  }), /missing/);
  assert.deepEqual(await expectStatus(await request(betaPath + catalog, owner), 200), []);
  assert.deepEqual((await rehearseServiceCatalogTransfer({ ...betaTransfer, mode: "apply" })).imported, [secondService.id]);

  type CatalogRow = { name: string; price: string; duration: number; categoryName: string | null; currency: string; active: boolean };
  const [alphaService] = await expectStatus<CatalogRow[]>(await request(alphaPath + catalog, owner), 200);
  assert.deepEqual(
    [alphaService.name, alphaService.price, alphaService.duration, alphaService.categoryName, alphaService.currency],
    [firstService.name, "15.25", 25, category.name, "AED"],
  );
  const betaServices = await expectStatus<CatalogRow[]>(await request(betaPath + catalog, admin), 200);
  assert.deepEqual(betaServices.map((row) => [row.name, row.price, row.active]), [[secondService.name, "32.60", false]]);
  assert.equal((await db.select().from(organizationServiceCatalogTable)).length, 2);
  await db.update(organizationModulesTable).set({ enabled: false }).where(and(
    eq(organizationModulesTable.organizationId, beta.id), eq(organizationModulesTable.module, "salon"),
  ));
  await expectStatus(await request(betaPath + catalog, admin), 403);
  await assert.rejects(rehearseServiceCatalogTransfer({ ...betaTransfer, mode: "apply" }), /module enabled/);
  const legacy = await expectStatus<Array<{ id: number; name: string }>>(await request("/api/services", owner), 200);
  assert.equal(legacy.find((row) => row.id === firstService.id)?.name, firstService.name);
  console.log("STAGE4_CATALOG_REHEARSAL_PASS");

  await db.update(organizationMembershipsTable).set({ active: false }).where(and(
    eq(organizationMembershipsTable.organizationId, alpha.id), eq(organizationMembershipsTable.staffId, first.id),
  ));
  await expectStatus(await request(alphaPath, owner), 404);
  await expectStatus(await request(`${alphaPath}/modules/salon`, owner), 404);
  await expectStatus(await request(alphaPath + catalog, owner), 404);
  await expectStatus(await request(betaPath, owner), 200);
  console.log("STAGE4_PLATFORM_SMOKE_PASS");
}

main().catch((error) => { console.error(error); process.exitCode = 1; }).finally(() => pool.end());
