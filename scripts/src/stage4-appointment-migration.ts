import { randomUUID } from "node:crypto";
import { and, eq, gt, inArray, lt } from "drizzle-orm";
import {
  db, appointmentsTable as legacy, clientsTable, staffTable, organizationsTable,
  organizationBookingsTable as bookings, organizationMembershipsTable as memberships, organizationBookingLedgerTable as archive,
  organizationModulesTable, organizationRoles, organizationServiceCatalogTable as catalog,
} from "@workspace/db";
import { bookingLedgerEvidence, type EvidenceReason, type Snapshot } from "./stage4-booking-ledger";
import { activeCalendarBookings, bookingOccupiesCalendar, lockStaffCalendar } from "../../artifacts/api-server/src/services/platform-calendar";

type BookingCopy = Omit<typeof bookings.$inferInsert, "id" | "requestKey">;
type Issue = {
  id: number;
  reason: "missing" | "assigned_elsewhere" | EvidenceReason | "service_unmapped" |
    "staff_unmapped" | "invalid_time" | "calendar_conflict" | "batch_conflict";
};

function dubaiTime(date: string, time: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(time)) return null;
  const value = new Date(`${date}T${time}:00+04:00`);
  if (!Number.isFinite(value.getTime()) || new Date(value.getTime() + 4 * 3_600_000).toISOString().slice(0, 16) !== `${date}T${time}`) {
    return null;
  }
  return value;
}

export async function rehearseAppointmentTransfer({
  organizationSlug, appointmentIds, mode,
}: { organizationSlug: string; appointmentIds: number[]; mode: "preview" | "apply" }) {
  if (process.env.NODE_ENV !== "test" && process.env.NODE_ENV !== "development") {
    throw new Error("Appointment transfer rehearsal requires a test or development environment.");
  }
  const ids = [...new Set(appointmentIds)].sort((a, b) => a - b);
  if (!ids.length || ids.length > 100 || ids.length !== appointmentIds.length ||
      ids.some((id) => !Number.isInteger(id) || id <= 0 || id > 2147483647)) {
    throw new Error("Provide between 1 and 100 distinct legacy appointment IDs.");
  }

  return db.transaction(async (tx) => {
    const [org] = await tx.select().from(organizationsTable)
      .where(and(eq(organizationsTable.slug, organizationSlug), eq(organizationsTable.active, true))).for("share");
    if (!org || org.currency !== "AED") throw new Error("Choose an active organization that uses AED.");
    const [salon] = await tx.select({ enabled: organizationModulesTable.enabled }).from(organizationModulesTable)
      .where(and(eq(organizationModulesTable.organizationId, org.id), eq(organizationModulesTable.module, "salon"))).for("share");
    if (!salon?.enabled) throw new Error("The target organization does not have the salon module enabled.");

    const source = await tx.select({ appointment: legacy, customerName: clientsTable.name }).from(legacy)
      .innerJoin(clientsTable, eq(clientsTable.id, legacy.clientId))
      .where(inArray(legacy.id, ids)).orderBy(legacy.id).for(mode === "apply" ? "update" : "share", { of: legacy });
    const sources = new Map(source.map((row) => [row.appointment.id, row]));
    const copies = await tx.select({ id: bookings.sourceAppointmentId, organizationId: bookings.organizationId }).from(bookings)
      .where(inArray(bookings.sourceAppointmentId, ids));
    const assigned = new Map(copies.map((row) => [row.id, row.organizationId]));
    if (mode === "apply") {
      const calendars = [...new Set(source.filter((row) => bookingOccupiesCalendar(row.appointment.status))
        .map((row) => row.appointment.staffId))].sort((a, b) => a - b);
      for (const staffId of calendars) await lockStaffCalendar(tx, org.id, staffId);
    }
    const services = await tx.select().from(catalog).where(and(
      eq(catalog.organizationId, org.id), inArray(catalog.sourceServiceId, source.map((row) => row.appointment.serviceId)),
    )).for("share");
    const serviceMap = new Map(services.map((row) => [row.sourceServiceId, row]));
    const staff = await tx.select({ id: staffTable.id, active: staffTable.isActive, member: memberships.active }).from(memberships)
      .innerJoin(staffTable, eq(memberships.staffId, staffTable.id))
      .where(and(eq(memberships.organizationId, org.id), inArray(memberships.role, organizationRoles),
        inArray(memberships.staffId, source.map((row) => row.appointment.staffId)))).for("share");
    const staffMap = new Map(staff.map((row) => [row.id, row]));
    const blocked: Issue[] = [];
    const alreadyImported: number[] = [];
    const candidates: Array<{ id: number; staffId: number; startsAt: Date; endsAt: Date; occupies: boolean; value: BookingCopy; entries: Snapshot[] }> = [];
    const now = new Date();

    for (const id of ids) {
      const row = sources.get(id);
      if (assigned.get(id) === org.id) { alreadyImported.push(id); continue; }
      if (assigned.has(id)) { blocked.push({ id, reason: "assigned_elsewhere" }); continue; }
      if (!row) { blocked.push({ id, reason: "missing" }); continue; }
      const appt = row.appointment;
      const startsAt = dubaiTime(appt.date, appt.startTime);
      const endsAt = dubaiTime(appt.date, appt.endTime);
      if (!startsAt || !endsAt || startsAt >= endsAt) { blocked.push({ id, reason: "invalid_time" }); continue; }
      const occupies = bookingOccupiesCalendar(appt.status);
      const upcoming = occupies && endsAt > now;
      const service = serviceMap.get(appt.serviceId);
      if (!service || service.currency !== org.currency || (upcoming && !service.active)) {
        blocked.push({ id, reason: "service_unmapped" }); continue;
      }
      const assignee = staffMap.get(appt.staffId);
      if (!assignee || (upcoming && (!assignee.active || !assignee.member))) {
        blocked.push({ id, reason: "staff_unmapped" }); continue;
      }
      const evidence = await bookingLedgerEvidence(tx, appt);
      if ("reason" in evidence) { blocked.push({ id, reason: evidence.reason }); continue; }
      candidates.push({
        id, staffId: appt.staffId, startsAt, endsAt, occupies, entries: evidence.entries,
        value: {
          organizationId: org.id, sourceAppointmentId: id, sourceStatus: appt.status, sourceChannel: appt.bookingSource,
          sourcePaymentStatus: appt.paymentStatus, staffId: appt.staffId,
          serviceId: service.id, serviceName: service.name, customerName: row.customerName,
          price: appt.totalPrice, currency: service.currency, startsAt, endsAt, createdAt: appt.createdAt,
        },
      });
    }

    const ready: typeof candidates = [];
    for (const candidate of candidates) {
      if (candidate.occupies) {
        const conflicts = await tx.select({ id: bookings.id }).from(bookings).where(and(
          eq(bookings.organizationId, org.id), eq(bookings.staffId, candidate.staffId), activeCalendarBookings(),
          lt(bookings.startsAt, candidate.endsAt), gt(bookings.endsAt, candidate.startsAt),
        )).limit(1);
        if (conflicts.length) { blocked.push({ id: candidate.id, reason: "calendar_conflict" }); continue; }
        if (ready.some((other) => other.occupies && other.staffId === candidate.staffId &&
          other.startsAt < candidate.endsAt && other.endsAt > candidate.startsAt)) {
          blocked.push({ id: candidate.id, reason: "batch_conflict" }); continue;
        }
      }
      ready.push(candidate);
    }

    const canApply = blocked.length === 0;
    if (mode === "apply" && canApply && ready.length) {
      const created = await tx.insert(bookings).values(ready.map((row) => ({ ...row.value, requestKey: randomUUID() })))
        .returning({ id: bookings.id, sourceAppointmentId: bookings.sourceAppointmentId });
      const bookingIds = new Map(created.map((booking) => [booking.sourceAppointmentId, booking.id]));
      const snapshots = ready.flatMap((row) => row.entries.map((entry) => ({
        ...entry, organizationId: org.id, bookingId: bookingIds.get(row.id)!,
      })));
      if (snapshots.length) await tx.insert(archive).values(snapshots);
    }
    return {
      organization: org.slug, blocked, alreadyImported, canApply,
      accountingEntries: mode === "apply" && !canApply ? 0 : ready.reduce((total, row) => total + row.entries.length, 0),
      ready: ready.map((row) => row.id),
      imported: mode === "apply" && canApply ? ready.map((row) => row.id) : [],
    };
  });
}
