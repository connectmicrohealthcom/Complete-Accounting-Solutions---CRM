import { and, inArray, isNull, or, sql } from "drizzle-orm";
import { organizationBookingsTable as bookings, type Appointment } from "@workspace/db";
import type { PlatformTransaction } from "./platform-scope";

const occupyingStatuses = ["pending", "confirmed", "in_progress"] satisfies Appointment["status"][];

export function bookingOccupiesCalendar(status: Appointment["status"] | null) {
  return status === null || occupyingStatuses.some((active) => active === status);
}

export function activeCalendarBookings() {
  return and(isNull(bookings.cancelledAt), or(isNull(bookings.sourceStatus), inArray(bookings.sourceStatus, occupyingStatuses)));
}

export async function lockStaffCalendar(tx: PlatformTransaction, organizationId: number, staffId: number) {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`organization-booking:${organizationId}:${staffId}`}::text COLLATE "C", 0))`);
}
