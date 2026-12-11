import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import bcrypt from "bcryptjs";
import { and, eq, count, inArray } from "drizzle-orm";
import {
  db, pool, staffTable, organizationsTable, organizationMembershipsTable,
  organizationModulesTable, organizationFeaturesTable, organizationSettingsAuditTable,
  accountsTable, appointmentsTable, clientsTable, salesTable, organizationBookingLedgerTable, organizationBookingsTable,
  journalEntriesTable, journalLinesTable, counterpartiesTable, accountingPrepaidBalancesTable, accountingPrepaidMovementsTable,
  accountingCardSettlementLinesTable, organizationServiceCatalogTable, serviceCategoriesTable, servicesTable,
} from "@workspace/db";
import { postSaleTx } from "../../artifacts/api-server/src/services/accounting";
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
      { ...migrationBase, bookingSource: "online", paymentStatus: "pending" },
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
    [colliding.id, "batch_conflict"], [online.id, "payment_details_invalid"], [paymentLinked.id, "journal_missing"],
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

  const providerReference = `mock_cs_stage4_${suffix}`;
  const publicToken = randomUUID();
  const [onlinePaid, onlinePending, paidStaff, invalidJournal, missingReceipt, duplicateReference] =
    await db.insert(appointmentsTable).values([
      { ...migrationBase, startTime: "16:00", endTime: "17:00", bookingSource: "online", paymentStatus: "paid",
        paymentProvider: "mock", paymentReference: providerReference, publicToken },
      { ...migrationBase, startTime: "17:00", endTime: "18:00", bookingSource: "online", paymentStatus: "pending",
        paymentProvider: "stripe", paymentReference: `cs_test_pending_${suffix}`, publicToken: randomUUID() },
      { ...migrationBase, startTime: "18:00", endTime: "19:00", paymentStatus: "paid", status: "completed" },
      { ...migrationBase, startTime: "19:00", endTime: "20:00", paymentStatus: "paid" },
      { ...migrationBase, startTime: "20:00", endTime: "21:00", bookingSource: "online", paymentStatus: "paid",
        paymentProvider: "mock", paymentReference: `mock_cs_missing_${suffix}` },
      { ...migrationBase, bookingSource: "online", paymentStatus: "pending", paymentProvider: "stripe", paymentReference: `cs_test_pending_${suffix}` },
    ]).returning();
  const duplicate = await rehearseAppointmentTransfer({ organizationSlug: alpha.slug, appointmentIds: [onlinePending.id], mode: "preview" });
  assert.deepEqual(duplicate.blocked, [{ id: onlinePending.id, reason: "payment_details_invalid" }]);
  await db.delete(appointmentsTable).where(eq(appointmentsTable.id, duplicateReference.id));
  const [paidSale, brokenSale] = await db.insert(salesTable).values([paidStaff, invalidJournal].map((appointment) => ({
    clientId: legacyClient.id, staffId: first.id, appointmentId: appointment.id,
    subtotal: appointment.totalPrice, total: appointment.totalPrice, paymentMethod: "cash" as const,
  }))).returning();
  const paidJournalId = await db.transaction((tx) => postSaleTx(tx, paidSale.id, first.id));
  const [payout] = await db.insert(journalEntriesTable).values({
    description: "Fixture shared payout", entryDate: legacyDate, referenceType: "accounting_card_settlement", source: "bank", status: "draft",
  }).returning();
  const [receipt] = await db.select().from(journalLinesTable).where(eq(journalLinesTable.journalEntryId, paidJournalId)).orderBy(journalLinesTable.id);
  await db.insert(accountingCardSettlementLinesTable).values({ journalEntryId: payout.id, receiptLineId: receipt.id });
  const shared = await rehearseAppointmentTransfer({ organizationSlug: alpha.slug, appointmentIds: [paidStaff.id], mode: "preview" });
  assert.deepEqual(shared.blocked, [{ id: paidStaff.id, reason: "shared_accounting" }]);
  await db.delete(accountingCardSettlementLinesTable).where(eq(accountingCardSettlementLinesTable.journalEntryId, payout.id));
  const accountIds = new Map((await db.select().from(accountsTable).where(inArray(accountsTable.code, ["1000", "1010", "2400"])))
    .map((account) => [account.code, account.id]));
  const [brokenJournal] = await db.insert(journalEntriesTable).values({
    description: "Unbalanced appointment fixture", entryDate: legacyDate, referenceType: "sale", referenceId: brokenSale.id, source: "sale",
  }).returning();
  await db.insert(journalLinesTable).values({
    journalEntryId: brokenJournal.id, accountId: accountIds.get("1000")!, debit: "120.30",
  });
  const [customer] = await db.insert(counterpartiesTable).values({
    type: "customer", name: legacyClient.name, clientId: legacyClient.id,
  }).returning();
  const [depositJournal] = await db.insert(journalEntriesTable).values({
    description: "Sandbox received deposit", entryDate: legacyDate, referenceType: "accounting_prepaid_balance",
    referenceId: onlinePaid.id, source: "prepaid",
  }).returning();
  await db.insert(journalLinesTable).values([
    { journalEntryId: depositJournal.id, accountId: accountIds.get("1010")!, debit: "120.30" },
    { journalEntryId: depositJournal.id, accountId: accountIds.get("2400")!, credit: "120.30", counterpartyId: customer.id },
  ]);
  const [deposit] = await db.insert(accountingPrepaidBalancesTable).values({
    kind: "deposit", reference: `MOCK-BOOKING-${onlinePaid.id}`, operationalSaleId: onlinePaid.id,
    counterpartyId: customer.id, customerName: legacyClient.name, originalAmount: "120.30",
    liabilityAccountId: accountIds.get("2400")!, journalEntryId: depositJournal.id,
  }).returning();
  const [refund] = await db.insert(journalEntriesTable).values({
    description: "Sandbox deposit refund", entryDate: legacyDate, referenceType: "accounting_prepaid_movement",
    referenceId: deposit.id, source: "prepaid", status: "reversed",
  }).returning();
  const [reversal] = await db.insert(journalEntriesTable).values({
    description: "Reverse sandbox refund", entryDate: legacyDate, referenceType: "accounting_prepaid_movement",
    referenceId: deposit.id, reversalOfId: refund.id, source: "reversal",
  }).returning();
  await db.insert(journalLinesTable).values([
    { journalEntryId: refund.id, accountId: accountIds.get("2400")!, debit: "30.00" },
    { journalEntryId: refund.id, accountId: accountIds.get("1000")!, credit: "30.00" },
    { journalEntryId: reversal.id, accountId: accountIds.get("2400")!, credit: "30.00" },
    { journalEntryId: reversal.id, accountId: accountIds.get("1000")!, debit: "30.00" },
  ]);
  await db.insert(accountingPrepaidMovementsTable).values({
    requestKey: randomUUID(), balanceId: deposit.id, movement: "refund", amount: "30.00", journalEntryId: refund.id,
  });
  const journalCount = (await db.select({ total: count() }).from(journalEntriesTable))[0].total;
  const onlineMigration = { organizationSlug: alpha.slug, appointmentIds: [onlinePaid.id, onlinePending.id, paidStaff.id] };
  const invalidPaymentRun = await rehearseAppointmentTransfer({
    organizationSlug: alpha.slug, appointmentIds: [onlinePaid.id, invalidJournal.id, missingReceipt.id], mode: "apply",
  });
  assert.deepEqual(invalidPaymentRun.blocked, [
    { id: invalidJournal.id, reason: "journal_unbalanced" }, { id: missingReceipt.id, reason: "journal_missing" },
  ]);
  assert.equal(invalidPaymentRun.accountingEntries, 0);
  assert.equal((await db.select().from(organizationBookingLedgerTable)).length, 0);
  const paymentPreview = await rehearseAppointmentTransfer({ ...onlineMigration, mode: "preview" });
  assert.equal(paymentPreview.canApply, true);
  assert.equal(paymentPreview.accountingEntries, 4);
  assert.equal((await db.select().from(organizationBookingLedgerTable)).length, 0);
  const paymentAttempts = await Promise.all(Array.from({ length: 2 }, () => rehearseAppointmentTransfer({ ...onlineMigration, mode: "apply" })));
  assert.deepEqual(paymentAttempts.flatMap((row) => row.imported), onlineMigration.appointmentIds);
  assert.deepEqual(paymentAttempts.flatMap((row) => row.alreadyImported), onlineMigration.appointmentIds);
  const paymentCopies = await db.select().from(organizationBookingsTable)
    .where(inArray(organizationBookingsTable.sourceAppointmentId, onlineMigration.appointmentIds));
  const onlineCopy = paymentCopies.find((row) => row.sourceAppointmentId === onlinePaid.id)!;
  const saleCopy = paymentCopies.find((row) => row.sourceAppointmentId === paidStaff.id)!;
  const paymentList = await expectStatus<Array<{ sourceChannel?: string; sourcePaymentStatus?: string }>>(
    await request(alphaBookings + migrationRange, owner), 200,
  );
  assert.equal(paymentList.some((row) => row.sourceChannel === "online" && row.sourcePaymentStatus === "pending"), true);
  assert.ok(!JSON.stringify(paymentList).includes(providerReference) && !JSON.stringify(paymentList).includes(publicToken));
  await expectStatus(await request(`${alphaBookings}/${onlineCopy.id}/cancel`, owner, "POST"), 409);
  const ledgerPath = `${alphaBookings}/${onlineCopy.id}/ledger`;
  type ArchivedJournal = { kind: string; status: string; lines: Array<{ accountCode: string; debit: string; credit: string }> };
  const snapshots = await expectStatus<ArchivedJournal[]>(await request(ledgerPath, owner), 200);
  assert.deepEqual(snapshots.map((row) => [row.kind, row.status]), [["deposit", "posted"], ["deposit_refund", "reversed"], ["reversal", "posted"]]);
  assert.ok(snapshots[0].lines.some((line) => line.accountCode === "2400" && line.credit === "120.30"));
  const [saleLedger] = await expectStatus<ArchivedJournal[]>(await request(`${alphaBookings}/${saleCopy.id}/ledger`, owner), 200);
  assert.ok(saleLedger.lines.some((line) => line.accountCode === "1000" && line.debit === "120.30"));
  await expectStatus(await request(ledgerPath, admin), 404);
  await expectStatus(await request(`${betaBookings}/${onlineCopy.id}/ledger`, admin), 403);
  assert.equal((await db.select({ total: count() }).from(journalEntriesTable))[0].total, journalCount);
  assert.equal((await db.select().from(organizationBookingLedgerTable)).length, 4);
  console.log("STAGE4_BOOKING_ACCOUNTING_REHEARSAL_PASS");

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
