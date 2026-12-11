import { Router, type IRouter, type Response } from "express";
import { and, eq, inArray, isNull, gt, lt } from "drizzle-orm";
import { z } from "zod/v4";
import {
  db, staffTable, organizationRoles, organizationBookingsTable as bookings,
  organizationBookingLedgerTable as archive, organizationModulesTable,
  organizationMembershipsTable as memberships, organizationServiceCatalogTable as services,
} from "@workspace/db";
import { activeCalendarBookings, bookingOccupiesCalendar, lockStaffCalendar } from "../services/platform-calendar";
import { canManageOrganization, hasSalonModule, organizationScope, organizationSlug, type PlatformTransaction } from "../services/platform-scope";

const router: IRouter = Router();
const path = "/:slug/bookings";
const id = z.number().int().min(1).max(2147483647);
const instant = z.iso.datetime({ offset: true }).transform((value) => new Date(value));
const BookingInput = z.strictObject({
  staffId: id,
  serviceId: id,
  customerName: z.string().trim().min(1).max(120),
  startsAt: instant,
  requestKey: z.uuid().transform((value) => value.toLowerCase()),
});
const BookingRange = z.object({ from: instant, to: instant })
  .refine(({ from, to }) => from < to && to.getTime() - from.getTime() <= 31 * 86_400_000);

const errors = {
  403: "Booking access is unavailable for this account.",
  404: "Organization or booking not found.",
  409: "The selected service or staff time is unavailable.",
};

function sendError(res: Response, status: keyof typeof errors, message = errors[status]) {
  res.status(status).json({ error: message });
}

async function bookingScope(tx: PlatformTransaction, staffId: number, slug: string) {
  const [org] = await organizationScope(tx, staffId, slug).for("share");
  if (!org) return { status: 404 as const };
  if (!await hasSalonModule(tx, org.id)) return { status: 403 as const };
  return { status: 200 as const, org };
}

type BookingWriteResult = { status: 200 | 201; row: typeof bookings.$inferSelect }
  | { status: keyof typeof errors; message?: string };

function bookingResponse(row: typeof bookings.$inferSelect) {
  const { organizationId, requestKey, createdBy, cancelledBy, sourceAppointmentId, sourceStatus, ...booking } = row;
  return { ...booking, status: row.cancelledAt ? "cancelled" : sourceStatus ?? "scheduled" };
}

router.get(path, async (req, res) => {
  const slug = organizationSlug.safeParse(req.params.slug);
  if (!slug.success) { sendError(res, 404); return; }
  const range = BookingRange.safeParse(req.query);
  if (!range.success) { res.status(400).json({ error: "Provide a date range of up to 31 days with time zone offsets." }); return; }
  const staffId = req.session.staffId!;
  const result = await db.transaction(async (tx) => {
    const scope = await bookingScope(tx, staffId, slug.data);
    if (scope.status !== 200) return scope;
    const rows = await tx.select().from(bookings).where(and(
      eq(bookings.organizationId, scope.org.id),
      canManageOrganization(scope.org.role) ? undefined : eq(bookings.staffId, staffId),
      lt(bookings.startsAt, range.data.to),
      gt(bookings.endsAt, range.data.from),
    )).orderBy(bookings.startsAt, bookings.id);
    return { status: 200 as const, rows };
  });
  if ("rows" in result) res.json(result.rows.map(bookingResponse));
  else sendError(res, result.status);
});

router.post(path, async (req, res) => {
  const slug = organizationSlug.safeParse(req.params.slug);
  if (!slug.success) { sendError(res, 404); return; }
  const input = BookingInput.safeParse(req.body);
  if (!input.success) { res.status(400).json({ error: "Choose a customer, catalog service, staff member and start time." }); return; }
  const actor = req.session.staffId!;
  const data = input.data;
  const result = await db.transaction(async (tx): Promise<BookingWriteResult> => {
    const scope = await bookingScope(tx, actor, slug.data);
    if (scope.status !== 200) return scope;
    if (!canManageOrganization(scope.org.role)) return { status: 403 as const };
    const organizationId = scope.org.id;
    await lockStaffCalendar(tx, organizationId, data.staffId);

    async function replay() {
      const [prior] = await tx.select().from(bookings).where(and(
        eq(bookings.organizationId, organizationId), eq(bookings.requestKey, data.requestKey),
      ));
      if (!prior) return undefined;
      const same = prior.serviceId === data.serviceId && prior.staffId === data.staffId &&
        prior.customerName === data.customerName && prior.startsAt.getTime() === data.startsAt.getTime();
      return same ? { status: 200 as const, row: prior } : { status: 409 as const, message: "This booking request has already been used." };
    }

    const prior = await replay();
    if (prior) return prior;
    if (data.startsAt <= new Date()) return { status: 409 as const, message: "Choose a booking time in the future." };

    const [service] = await tx.select().from(services).where(and(
      eq(services.organizationId, organizationId), eq(services.id, data.serviceId), eq(services.active, true),
    )).for("share");
    const [staff] = await tx.select({ id: staffTable.id }).from(memberships)
      .innerJoin(staffTable, eq(staffTable.id, memberships.staffId))
      .where(and(eq(memberships.organizationId, organizationId), eq(memberships.staffId, data.staffId),
        eq(memberships.active, true), inArray(memberships.role, organizationRoles), eq(staffTable.isActive, true))).for("share");
    if (!staff || !service || service.duration <= 0 || service.currency !== scope.org.currency) return { status: 409 as const };
    const endsAt = new Date(data.startsAt.getTime() + service.duration * 60_000);
    const [overlap] = await tx.select({ id: bookings.id }).from(bookings).where(and(
      eq(bookings.organizationId, organizationId), eq(bookings.staffId, data.staffId), activeCalendarBookings(),
      lt(bookings.startsAt, endsAt), gt(bookings.endsAt, data.startsAt),
    )).limit(1);
    if (overlap) return { status: 409 as const, message: "That staff member already has a booking in this organization at that time." };

    const [row] = await tx.insert(bookings).values({
      ...data, organizationId, endsAt, serviceName: service.name,
      price: service.price, currency: service.currency, createdBy: actor,
    }).onConflictDoNothing({ target: [bookings.organizationId, bookings.requestKey] }).returning();
    if (row) return { status: 201 as const, row };
    return await replay() ?? { status: 409 as const };
  });
  if ("row" in result) res.status(result.status).json(bookingResponse(result.row));
  else sendError(res, result.status, "message" in result ? result.message : undefined);
});

router.get(`${path}/:id/ledger`, async (req, res) => {
  const slug = organizationSlug.safeParse(req.params.slug);
  const bookingId = id.safeParse(Number(req.params.id));
  if (!slug.success || !bookingId.success) { sendError(res, 404); return; }
  const result = await db.transaction(async (tx) => {
    const scope = await bookingScope(tx, req.session.staffId!, slug.data);
    if (scope.status !== 200) return scope;
    if (!canManageOrganization(scope.org.role)) return { status: 403 as const };
    const organizationId = scope.org.id;
    const [accounting] = await tx.select({ enabled: organizationModulesTable.enabled }).from(organizationModulesTable)
      .where(and(eq(organizationModulesTable.organizationId, organizationId), eq(organizationModulesTable.module, "accounting"))).for("share");
    if (!accounting?.enabled) return { status: 403 as const };
    const [booking] = await tx.select({ id: bookings.id }).from(bookings)
      .where(and(eq(bookings.organizationId, organizationId), eq(bookings.id, bookingId.data)));
    if (!booking) return { status: 404 as const };
    const entries = await tx.select({
      id: archive.id, kind: archive.kind, status: archive.status, entryDate: archive.entryDate, lines: archive.lines,
    }).from(archive).where(and(eq(archive.organizationId, organizationId), eq(archive.bookingId, booking.id)))
      .orderBy(archive.entryDate, archive.id);
    return { status: 200 as const, entries };
  });
  if ("entries" in result) res.json(result.entries);
  else sendError(res, result.status);
});

router.post(`${path}/:id/cancel`, async (req, res) => {
  const slug = organizationSlug.safeParse(req.params.slug);
  const bookingId = id.safeParse(Number(req.params.id));
  if (!slug.success || !bookingId.success) { sendError(res, 404); return; }
  const actor = req.session.staffId!;
  const result = await db.transaction(async (tx): Promise<BookingWriteResult> => {
    const scope = await bookingScope(tx, actor, slug.data);
    if (scope.status !== 200) return scope;
    if (!canManageOrganization(scope.org.role)) return { status: 403 as const };

    const filter = and(eq(bookings.organizationId, scope.org.id), eq(bookings.id, bookingId.data));
    const [booking] = await tx.select().from(bookings).where(filter);
    if (!booking) return { status: 404 as const };
    const [entry] = await tx.select({ id: archive.id }).from(archive)
      .where(and(eq(archive.organizationId, scope.org.id), eq(archive.bookingId, booking.id))).limit(1);
    if (booking.sourceChannel === "online" || entry || (booking.sourcePaymentStatus && booking.sourcePaymentStatus !== "unpaid")) {
      return { status: 409 as const, message: "This imported booking must be handled in the original booking or payment workflow." };
    }
    if (!bookingOccupiesCalendar(booking.sourceStatus)) return { status: 409 as const, message: "This historical appointment is already closed." };
    await lockStaffCalendar(tx, scope.org.id, booking.staffId);
    const [updated] = await tx.update(bookings).set({ cancelledAt: new Date(), cancelledBy: actor })
      .where(and(filter, isNull(bookings.cancelledAt))).returning();
    if (updated) return { status: 200 as const, row: updated };
    const [prior] = await tx.select().from(bookings).where(filter);
    return prior ? { status: 200 as const, row: prior } : { status: 404 as const };
  });
  if ("row" in result) res.json(bookingResponse(result.row));
  else sendError(res, result.status, result.message);
});

export default router;
