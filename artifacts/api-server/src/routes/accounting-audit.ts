import { Router, type IRouter } from "express";
import { and, desc, eq, lt, sql } from "drizzle-orm";
import { accountingAuditLogTable as audit, db, staffTable } from "@workspace/db";
import { requireAccountingAccess } from "../services/accounting-access";
import { isCalendarDate } from "../services/accounting";

const router: IRouter = Router();
const pageSize = 50;

router.get("/accounting/audit", requireAccountingAccess("view_audit"), async (req, res) => {
  const { from, to, before } = req.query;
  const cursor = typeof before === "string" && /^\d+$/.test(before) ? Number(before) : null;
  if (!isCalendarDate(from) || !isCalendarDate(to) || from > to ||
      (before !== undefined && (cursor === null || cursor < 1 || cursor > 2147483647))) {
    res.status(400).json({ error: "Enter a valid date range." });
    return;
  }

  const rows = await db.select({
    id: audit.id,
    action: audit.action,
    entityType: audit.entityType,
    entityId: audit.entityId,
    actorId: audit.actorId,
    actorName: staffTable.name,
    createdAt: audit.createdAt,
    reason: sql<string | null>`CASE WHEN ${audit.action} = 'reopen' AND ${audit.entityType} = 'accounting_period'
      OR ${audit.action} = 'extend_expiry'
      THEN ${audit.afterData}::jsonb ->> 'reason' END`,
  }).from(audit).leftJoin(staffTable, eq(audit.actorId, staffTable.id))
    .where(and(
      sql`${audit.createdAt} >= (${from}::date::timestamp AT TIME ZONE 'Asia/Dubai')`,
      sql`${audit.createdAt} < ((${to}::date + 1)::timestamp AT TIME ZONE 'Asia/Dubai')`,
      cursor === null ? undefined : lt(audit.id, cursor),
    )).orderBy(desc(audit.id)).limit(pageSize + 1);

  const events = rows.slice(0, pageSize);
  res.json({ events, next: rows.length > pageSize ? events[pageSize - 1].id : null });
});

export default router;
