import type { Request, RequestHandler } from "express";
import { and, eq } from "drizzle-orm";
import { accountingAccessTable as grants, db, existingManagerCapabilities, type AccountingCapability } from "@workspace/db";
import type { AccountingTransaction } from "./accounting";

export function managerDefault(capability: AccountingCapability) {
  return existingManagerCapabilities.some((item) => item === capability);
}

export async function hasAccountingAccess(reader: typeof db | AccountingTransaction, request: Request, capability: AccountingCapability) {
  const { role, staffId } = request.session;
  if (role === "admin") return true;
  if (role !== "manager" || !staffId) return false;
  const [grant] = await reader.select({ allowed: grants.allowed }).from(grants)
    .where(and(eq(grants.staffId, staffId), eq(grants.capability, capability))).limit(1);
  return grant?.allowed ?? managerDefault(capability);
}

export function requireAccountingAccess(capability: AccountingCapability): RequestHandler {
  return async (req, res, next) => {
    if (!await hasAccountingAccess(db, req, capability)) {
      res.status(403).json({ error: "Your administrator has not granted access to this accounting action." });
      return;
    }
    next();
  };
}
