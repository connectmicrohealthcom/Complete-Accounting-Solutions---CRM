import { Router, type IRouter } from "express";
import { and, eq } from "drizzle-orm";
import { accountingAccessTable as grants, accountingCapabilities, staffTable, db, type AccountingCapability } from "@workspace/db";
import { requireRole } from "../middleware/auth";
import { audit } from "../services/accounting";

const router: IRouter = Router();
const path = "/accounting/access";

router.get(path, async (req, res) => {
  if (req.session.role === "admin") {
    res.json({ capabilities: accountingCapabilities, canManage: true });
    return;
  }
  const rows = await db.select({ capability: grants.capability }).from(grants).where(eq(grants.staffId, req.session.staffId!));
  res.json({ capabilities: rows.map((row) => row.capability), canManage: false });
});

router.get(`${path}/staff`, requireRole("admin"), async (_req, res) => {
  const [staff, assigned] = await Promise.all([
    db.select({ id: staffTable.id, name: staffTable.name }).from(staffTable)
      .where(and(eq(staffTable.isActive, true), eq(staffTable.role, "manager"))).orderBy(staffTable.name),
    db.select().from(grants),
  ]);
  res.json(staff.map((member) => ({ ...member, capabilities: assigned.filter((grant) => grant.staffId === member.id).map((grant) => grant.capability) })));
});

router.put(`${path}/staff/:id`, requireRole("admin"), async (req, res) => {
  const id = Number(req.params.id);
  const { capability, allowed } = req.body ?? {};
  if (!Number.isInteger(id) || id < 1 || id > 2147483647 ||
      !accountingCapabilities.includes(capability) || typeof allowed !== "boolean") {
    res.status(400).json({ error: "Choose a finance manager and a valid accounting permission." });
    return;
  }
  const role = capability as AccountingCapability;
  const result = await db.transaction(async (tx) => {
    const [staff] = await tx.select({ id: staffTable.id }).from(staffTable)
      .where(and(eq(staffTable.id, id), eq(staffTable.isActive, true), eq(staffTable.role, "manager"))).for("update");
    if (!staff) return null;
    const changed = allowed
      ? await tx.insert(grants).values({ staffId: id, capability: role }).onConflictDoNothing().returning()
      : await tx.delete(grants).where(and(eq(grants.staffId, id), eq(grants.capability, role))).returning();
    if (changed.length) await audit(tx, allowed ? "grant" : "revoke", "accounting_access", id, null, { capability: role, allowed }, req.session.staffId);
    return { staffId: id, capability: role, allowed };
  });
  if (!result) { res.status(404).json({ error: "Active finance manager not found." }); return; }
  res.json(result);
});

export default router;
