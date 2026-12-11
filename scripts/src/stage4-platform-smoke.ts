import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import bcrypt from "bcryptjs";
import { and, eq, count } from "drizzle-orm";
import {
  db, pool, staffTable, organizationsTable, organizationMembershipsTable,
  organizationModulesTable, organizationFeaturesTable, organizationSettingsAuditTable,
  appointmentsTable, clientsTable, salesTable, organizationBookingsTable, organizationServiceCatalogTable, serviceCategoriesTable, servicesTable,
} from "@workspace/db";
import { rehearseServiceCatalogTransfer } from "./stage4-catalog-migration";
import { rehearseAppointmentTransfer } from "./stage4-appointment-migration";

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
  const body = await response.text();
  assert.equal(response.status, expected, `${response.url} returned ${body.replace(/<[^>]+>/g, " ").slice(0, 1600)}`);
  return JSON.parse(body) as T;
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

  type CatalogRow = { id: number; name: string; price: string; duration: number; categoryName: string | null; currency: string; active: boolean };
  const [alphaService] = await expectStatus<CatalogRow[]>(await request(alphaPath + catalog, owner), 200);
  assert.deepEqual(
    [alphaService.name, alphaService.price, alphaService.duration, alphaService.categoryName, alphaService.currency],
    [firstService.name, "15.25", 25, category.name, "AED"],
  );
  const betaServices = await expectStatus<CatalogRow[]>(await request(betaPath + catalog, admin), 200);
  assert.deepEqual(betaServices.map((row) => [row.name, row.price, row.active]), [[secondService.name, "32.60", false]]);
  assert.equal((await db.select().from(organizationServiceCatalogTable)).length, 2);
  const alphaBookings = `${alphaPath}/bookings`;
  const betaBookings = `${betaPath}/bookings`;
  const start = new Date(Date.now() + 48 * 60 * 60_000);
  start.setUTCSeconds(0, 0);
  const atMinutes = (minutes: number) => new Date(start.getTime() + minutes * 60_000).toISOString();
  const query = `?from=${encodeURIComponent(atMinutes(-60))}&to=${encodeURIComponent(atMinutes(120))}`;
  const [legacyBefore] = await db.select({ total: count() }).from(appointmentsTable);
  await expectStatus(await request(alphaBookings + query), 401);
  await expectStatus(await request(alphaBookings + query, admin), 404);
  await expectStatus(await request(alphaBookings + "?from=2031-01-01T12:00:00&to=2031-01-01T15:00:00", owner), 400);
  const alphaInput = {
    serviceId: alphaService.id, staffId: first.id, startsAt: atMinutes(0),
    customerName: "Alpha test customer", requestKey: randomUUID(),
  };
  await expectStatus(await request(alphaBookings, admin, "POST", alphaInput), 404);
  await expectStatus(await request(alphaBookings, owner, "POST", { ...alphaInput, staffId: second.id }), 409);
  await expectStatus(await request(alphaBookings, owner, "POST", { ...alphaInput, serviceId: betaServices[0].id }), 409);
  await expectStatus(await request(betaBookings, admin, "POST", { ...alphaInput, serviceId: betaServices[0].id }), 409);
  const responses = await Promise.all([request(alphaBookings, owner, "POST", alphaInput), request(alphaBookings, owner, "POST", alphaInput)]);
  assert.deepEqual(responses.map((response) => response.status).sort(), [200, 201]);
  type Booking = { id: number; staffId: number; endsAt: string; price: string; status: string; cancelledAt: string | null };
  const booked = await expectStatus<Booking>(responses.find((response) => response.status === 201)!, 201);
  const replayed = await expectStatus<Booking>(responses.find((response) => response.status === 200)!, 200);
  assert.equal(booked.id, replayed.id);
  assert.equal(booked.endsAt, atMinutes(25));
  assert.equal(booked.price, "15.25");
  await expectStatus(await request(alphaBookings, owner, "POST", { ...alphaInput, startsAt: atMinutes(0).replace("Z", "+00:00") }), 200);
  await expectStatus(await request(alphaBookings, owner, "POST", { ...alphaInput, customerName: "Different test customer" }), 409);
  await expectStatus(await request(alphaBookings, owner, "POST", { ...alphaInput, startsAt: atMinutes(10), requestKey: randomUUID() }), 409);
  await expectStatus(await request(alphaBookings, owner, "POST", { ...alphaInput, startsAt: atMinutes(25), requestKey: randomUUID() }), 201);

  const contested = await Promise.all([0, 1].map(() => request(alphaBookings, owner, "POST", {
    ...alphaInput, startsAt: atMinutes(60), requestKey: randomUUID(),
  })));
  assert.deepEqual(contested.map((response) => response.status).sort(), [201, 409]);
  await expectStatus(await request(`${betaBookings}/${booked.id}/cancel`, admin, "POST"), 404);
  const cancel = await expectStatus<Booking>(await request(`${alphaBookings}/${booked.id}/cancel`, owner, "POST"), 200);
  assert.equal(cancel.status, "cancelled");
  const repeatCancel = await expectStatus<Booking>(await request(`${alphaBookings}/${booked.id}/cancel`, owner, "POST"), 200);
  assert.equal(repeatCancel.cancelledAt, cancel.cancelledAt);
  await expectStatus(await request(alphaBookings, owner, "POST", { ...alphaInput, requestKey: randomUUID() }), 201);

  await rehearseServiceCatalogTransfer({ organizationSlug: beta.slug, serviceIds: [thirdService.id], mode: "apply" });
  const betaCatalog = await expectStatus<CatalogRow[]>(await request(betaPath + catalog, admin), 200);
  const betaActiveService = betaCatalog.find((service) => service.active)!;
  const betaInput = { ...alphaInput, serviceId: betaActiveService.id, customerName: "Beta test customer", requestKey: randomUUID() };
  await expectStatus(await request(betaBookings, owner, "POST", betaInput), 403);
  const betaBooking = await expectStatus<Booking>(await request(betaBookings, admin, "POST", betaInput), 201);
  await expectStatus(await request(betaBookings, admin, "POST", { ...betaInput, staffId: second.id, requestKey: randomUUID() }), 201);
  await expectStatus(await request(`${betaBookings}/${betaBooking.id}/cancel`, owner, "POST"), 403);
  const assigned = await expectStatus<Booking[]>(await request(betaBookings + query, owner), 200);
  const managed = await expectStatus<Booking[]>(await request(betaBookings + query, admin), 200);
  assert.deepEqual(assigned.map((row) => row.id), [betaBooking.id]);
  assert.equal(managed.length, 2);
  const alphaRows = await expectStatus<Booking[]>(await request(alphaBookings + query, owner), 200);
  assert.equal(alphaRows.length, 4);
  assert.ok(alphaRows.every((row) => row.id !== betaBooking.id));
  const [legacyAfter] = await db.select({ total: count() }).from(appointmentsTable);
  assert.equal(legacyAfter.total, legacyBefore.total);
  const [stored] = await db.select().from(organizationBookingsTable).where(eq(organizationBookingsTable.id, booked.id));
  for (const [override, constraint] of [
    [{ serviceId: betaActiveService.id }, "organization_bookings_service_fk"],
    [{ staffId: second.id }, "organization_bookings_staff_fk"],
  ] as const) {
    const { id: _id, ...values } = stored;
    await assert.rejects(db.insert(organizationBookingsTable).values({
      ...values, ...override, requestKey: randomUUID(),
    }), (error: unknown) => error instanceof Error &&
      (error.cause as { code?: string; constraint?: string } | undefined)?.code === "23503" &&
      (error.cause as { constraint?: string }).constraint === constraint);
  }
  assert.equal((await db.select().from(organizationBookingsTable)).length, 6);
  console.log("STAGE4_SCOPED_BOOKINGS_PASS");

  const legacyDate = new Date(Date.now() + 5 * 86_400_000).toISOString().slice(0, 10);
  const [legacyClient] = await db.insert(clientsTable).values({ name: "Legacy appointment fixture", phone: "0500000038" }).returning();
  const migrationBase = {
    date: legacyDate, clientId: legacyClient.id, serviceId: firstService.id, staffId: first.id, status: "confirmed" as const,
    startTime: "14:00", endTime: "15:00", totalPrice: "120.30",
  };
  const [scheduled, colliding, cancelled, completed, online, paymentLinked, wrongStaff, wrongService, invalidTime] =
    await db.insert(appointmentsTable).values([
      migrationBase,
      { ...migrationBase, startTime: "14:45", endTime: "15:15" },
      { ...migrationBase, startTime: "11:00", endTime: "11:30", status: "cancelled" },
      { ...migrationBase, startTime: "11:00", endTime: "11:30", status: "completed" },
      { ...migrationBase, bookingSource: "online" },
      migrationBase,
      { ...migrationBase, staffId: second.id },
      { ...migrationBase, serviceId: thirdService.id },
      { ...migrationBase, date: "2026-02-30" },
    ]).returning();
  await db.insert(salesTable).values({
    appointmentId: paymentLinked.id, clientId: legacyClient.id, staffId: first.id, subtotal: "120.30", total: "120.30", paymentMethod: "cash",
  });
  const migration = { organizationSlug: alpha.slug, appointmentIds: [scheduled.id, cancelled.id, completed.id] };
  const preview = await rehearseAppointmentTransfer({ ...migration, mode: "preview" });
  assert.deepEqual(preview.ready, [scheduled.id, cancelled.id, completed.id]);
  assert.deepEqual(preview.imported, []);
  assert.equal(preview.canApply, true);
  const rejectedBatch = await rehearseAppointmentTransfer({
    organizationSlug: alpha.slug,
    appointmentIds: [scheduled.id, colliding.id, online.id, paymentLinked.id, wrongStaff.id, wrongService.id, invalidTime.id, 2147483647],
    mode: "apply",
  });
  assert.equal(rejectedBatch.canApply, false);
  assert.deepEqual(rejectedBatch.imported, []);
  assert.deepEqual(new Map(rejectedBatch.blocked.map((row) => [row.id, row.reason])), new Map([
    [colliding.id, "batch_conflict"], [online.id, "payment_or_online"], [paymentLinked.id, "payment_or_online"],
    [wrongStaff.id, "staff_unmapped"], [wrongService.id, "service_unmapped"], [invalidTime.id, "invalid_time"], [2147483647, "missing"],
  ]));
  assert.equal((await db.select().from(organizationBookingsTable)).length, 6);
  const transfers = await Promise.all(Array.from({ length: 2 }, () => rehearseAppointmentTransfer({ ...migration, mode: "apply" })));
  assert.deepEqual(transfers.flatMap((result) => result.imported), migration.appointmentIds);
  assert.deepEqual(transfers.flatMap((result) => result.alreadyImported), migration.appointmentIds);
  const otherOrg = await rehearseAppointmentTransfer({ ...migration, organizationSlug: beta.slug, mode: "preview" });
  assert.deepEqual(otherOrg.blocked.map(({ reason }) => reason), Array(3).fill("assigned_elsewhere"));
  const existingConflict = await rehearseAppointmentTransfer({ organizationSlug: alpha.slug, appointmentIds: [colliding.id], mode: "preview" });
  assert.deepEqual(existingConflict.blocked, [{ id: colliding.id, reason: "calendar_conflict" }]);

  const migrationRange = `?from=${legacyDate}T00:00:00Z&to=${legacyDate}T23:59:00Z`;
  const migrationBookings = await expectStatus<Array<Booking & { startsAt: string; sourceAppointmentId?: number }>>(
    await request(alphaBookings + migrationRange, owner), 200,
  );
  assert.deepEqual(migrationBookings.map((row) => row.status).sort(), ["cancelled", "completed", "confirmed"]);
  const scheduledCopy = migrationBookings.find((row) => row.status === "confirmed")!;
  assert.equal(scheduledCopy.price, "120.30");
  assert.equal(scheduledCopy.startsAt, `${legacyDate}T10:00:00.000Z`);
  assert.equal(scheduledCopy.endsAt, `${legacyDate}T11:00:00.000Z`);
  assert.equal(scheduledCopy.sourceAppointmentId, undefined);
  const closedCopy = migrationBookings.find((row) => row.status === "completed")!;
  await expectStatus(await request(`${alphaBookings}/${closedCopy.id}/cancel`, owner, "POST"), 409);
  await expectStatus(await request(alphaBookings, owner, "POST", {
    ...alphaInput, startsAt: `${legacyDate}T07:00:00Z`, requestKey: randomUUID(),
  }), 201);
  await expectStatus(await request(alphaBookings, owner, "POST", {
    ...alphaInput, startsAt: `${legacyDate}T10:00:00Z`, requestKey: randomUUID(),
  }), 409);
  assert.deepEqual(await expectStatus(await request(betaBookings + migrationRange, admin), 200), []);
  const cancelledTransfer = await expectStatus<Booking>(
    await request(`${alphaBookings}/${scheduledCopy.id}/cancel`, owner, "POST"), 200,
  );
  assert.equal(cancelledTransfer.status, "cancelled");
  const [original] = await db.select().from(appointmentsTable).where(eq(appointmentsTable.id, scheduled.id));
  assert.equal(original.status, "confirmed");
  assert.equal(original.startTime, "14:00");
  console.log("STAGE4_APPOINTMENT_REHEARSAL_PASS");

  await db.update(organizationModulesTable).set({ enabled: false }).where(and(
    eq(organizationModulesTable.organizationId, beta.id), eq(organizationModulesTable.module, "salon"),
  ));
  await expectStatus(await request(betaPath + catalog, admin), 403);
  await expectStatus(await request(betaBookings + query, admin), 403);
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
  await expectStatus(await request(alphaBookings + query, owner), 404);
  await expectStatus(await request(betaPath, owner), 200);
  console.log("STAGE4_PLATFORM_SMOKE_PASS");
}

main().catch((error) => { console.error(error); process.exitCode = 1; }).finally(() => pool.end());
