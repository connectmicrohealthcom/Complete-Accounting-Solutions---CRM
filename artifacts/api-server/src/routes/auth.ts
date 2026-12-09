import { Router, type IRouter } from "express";
import { eq } from "drizzle-orm";
import { db, staffTable } from "@workspace/db";
import bcrypt from "bcryptjs";
import { LoginBody } from "@workspace/api-zod";
import { accountFingerprint, requireAuth } from "../middleware/auth";

const router: IRouter = Router();

router.post("/auth/login", async (req, res): Promise<void> => {
  const parsed = LoginBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.message });
    return;
  }

  const { email, password } = parsed.data;
  const [staff] = await db.select().from(staffTable).where(eq(staffTable.email, email));

  if (!staff || !staff.isActive) {
    res.status(401).json({ error: "Invalid credentials" });
    return;
  }

  const valid = await bcrypt.compare(password, staff.passwordHash);
  if (!valid) {
    res.status(401).json({ error: "Invalid credentials" });
    return;
  }

  await new Promise<void>((resolve, reject) => {
    req.session.regenerate((error) => error ? reject(error) : resolve());
  });
  req.session.staffId = staff.id;
  req.session.role = staff.role;
  req.session.accountFingerprint = accountFingerprint(staff.passwordHash);
  await new Promise<void>((resolve, reject) => {
    req.session.save((error) => error ? reject(error) : resolve());
  });

  const { passwordHash: _ph, ...safeStaff } = staff;
  res.json({
    user: {
      ...safeStaff,
      commissionRate: safeStaff.commissionRate ? Number(safeStaff.commissionRate) : null,
      targetMonthly: safeStaff.targetMonthly ? Number(safeStaff.targetMonthly) : null,
    },
  });
});

router.post("/auth/logout", (req, res, next): void => {
  req.session.destroy((error) => {
    if (error) return next(error);
    res.json({ ok: true });
  });
});

router.get("/auth/me", requireAuth, async (req, res): Promise<void> => {
  const { staffId } = req.session;
  if (!staffId) {
    res.status(401).json({ error: "Not authenticated" });
    return;
  }

  const [staff] = await db.select().from(staffTable).where(eq(staffTable.id, staffId));
  if (!staff) {
    res.status(401).json({ error: "Not authenticated" });
    return;
  }

  const { passwordHash: _ph, ...safeStaff } = staff;
  res.json({
    ...safeStaff,
    commissionRate: safeStaff.commissionRate ? Number(safeStaff.commissionRate) : null,
    targetMonthly: safeStaff.targetMonthly ? Number(safeStaff.targetMonthly) : null,
  });
});

export default router;
