import type { RequestHandler } from "express";
import { createHash } from "node:crypto";
import { db, staffTable } from "@workspace/db";
import { eq } from "drizzle-orm";

declare module "express-session" {
  interface SessionData {
    staffId?: number;
    role?: string;
    accountFingerprint?: string;
  }
}

export function accountFingerprint(passwordHash: string): string {
  return createHash("sha256").update(passwordHash).digest("hex");
}

export const requireAuth: RequestHandler = async (req, res, next) => {
  const { staffId } = req.session;
  if (!staffId) {
    res.status(401).json({ error: "Not authenticated" });
    return;
  }

  const [staff] = await db.select({
    isActive: staffTable.isActive,
    role: staffTable.role,
    passwordHash: staffTable.passwordHash,
  }).from(staffTable).where(eq(staffTable.id, staffId));

  if (!staff?.isActive || req.session.accountFingerprint !== accountFingerprint(staff.passwordHash)) {
    res.status(401).json({ error: "Not authenticated" });
    return;
  }

  req.session.role = staff.role;
  next();
};

export const requireRole = (...roles: string[]): RequestHandler => (req, res, next) => {
  const { role } = req.session;
  if (!role || !roles.includes(role)) {
    res.status(403).json({ error: "Insufficient permissions" });
    return;
  }
  next();
};
