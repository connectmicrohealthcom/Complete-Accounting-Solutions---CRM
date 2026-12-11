import { Router, type IRouter } from "express";
import { and, eq, getTableColumns, inArray, sql } from "drizzle-orm";
import { accountingPartyVatTable as defaults, counterpartiesTable as parties, db, taxCodesTable } from "@workspace/db";
import { audit, type AccountingTransaction } from "../services/accounting";
import { requireAccountingAccess } from "../services/accounting-access";

const router: IRouter = Router();
const path = "/accounting/vat-parties";
const { requestKey: _requestKey, ...presetColumns } = getTableColumns(defaults);
const vatAccess = requireAccountingAccess("manage_vat");

function parsePreset(body: Record<string, unknown>) {
  const { taxCodeId = null, taxMode, roundVat } = body;
  if ((taxCodeId !== null && (typeof taxCodeId !== "number" || !Number.isInteger(taxCodeId) || taxCodeId < 1 || taxCodeId > 2147483647)) ||
      (taxMode !== "exclusive" && taxMode !== "inclusive") || typeof roundVat !== "boolean") return null;
  return { taxCodeId, taxMode, roundVat } as const;
}

async function validTaxCode(tx: AccountingTransaction, id: number | null) {
  if (id === null) return true;
  const [code] = await tx.select({ id: taxCodesTable.id }).from(taxCodesTable)
    .where(and(eq(taxCodesTable.id, id), eq(taxCodesTable.isActive, true))).for("share");
  return !!code;
}

router.get(path, async (_req, res) => {
  const rows = await db.select({ id: parties.id, name: parties.name, type: parties.type, preset: presetColumns })
    .from(parties).leftJoin(defaults, eq(defaults.counterpartyId, parties.id))
    .where(inArray(parties.type, ["customer", "vendor"])).orderBy(parties.name, parties.id);
  res.json(rows);
});

router.post(path, vatAccess, async (req, res) => {
  const name = typeof req.body?.name === "string" ? req.body.name.trim() : "";
  const { type, requestKey } = req.body ?? {};
  const preset = parsePreset(req.body ?? {});
  if (!name || name.length > 160 || (type !== "customer" && type !== "vendor") || !preset ||
      typeof requestKey !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(requestKey)) {
    res.status(400).json({ error: "Enter a customer or supplier name and valid VAT defaults." }); return;
  }
  const created = await db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(1128354569, hashtext(${requestKey.toLowerCase()}))`);
    const [prior] = await tx.select({ id: parties.id, name: parties.name, type: parties.type, preset: presetColumns })
      .from(defaults).innerJoin(parties, eq(defaults.counterpartyId, parties.id)).where(eq(defaults.requestKey, requestKey));
    if (prior) {
      if (prior.name !== name || prior.type !== type || prior.preset.taxCodeId !== preset.taxCodeId ||
          prior.preset.taxMode !== preset.taxMode || prior.preset.roundVat !== preset.roundVat) {
        return { status: 409, body: { error: "This request key belongs to a different saved party or its defaults changed." } };
      }
      return { status: 200, body: prior };
    }
    if (!await validTaxCode(tx, preset.taxCodeId)) return { status: 400, body: { error: "Choose an active VAT code." } };
    const [party] = await tx.insert(parties).values({ name, type }).returning({ id: parties.id, name: parties.name, type: parties.type });
    const [profile] = await tx.insert(defaults).values({ counterpartyId: party.id, requestKey, ...preset }).returning(presetColumns);
    await audit(tx, "create", "accounting_party_vat", party.id, null, { ...party, preset: profile }, req.session.staffId);
    return { status: 201, body: { ...party, preset: profile } };
  });
  res.status(created.status).json(created.body);
});

router.put(`${path}/:id`, vatAccess, async (req, res) => {
  const id = Number(req.params.id);
  const preset = parsePreset(req.body ?? {});
  if (!Number.isInteger(id) || id < 1 || id > 2147483647 || !preset) {
    res.status(400).json({ error: "Choose a party and valid VAT defaults." }); return;
  }
  const result = await db.transaction(async (tx) => {
    const [party] = await tx.select({ id: parties.id, name: parties.name, type: parties.type }).from(parties)
      .where(and(eq(parties.id, id), inArray(parties.type, ["customer", "vendor"]))).for("update");
    if (!party) return { status: 404, body: { error: "Saved party not found." } };
    if (!await validTaxCode(tx, preset.taxCodeId)) return { status: 400, body: { error: "Choose an active VAT code." } };
    const [before] = await tx.select(presetColumns).from(defaults).where(eq(defaults.counterpartyId, id));
    if (before && before.taxCodeId === preset.taxCodeId && before.taxMode === preset.taxMode && before.roundVat === preset.roundVat) {
      return { status: 200, body: { ...party, preset: before } };
    }
    const [after] = await tx.insert(defaults).values({ counterpartyId: id, ...preset })
      .onConflictDoUpdate({ target: defaults.counterpartyId, set: preset }).returning(presetColumns);
    await audit(tx, "update", "accounting_party_vat", id, before, after, req.session.staffId);
    return { status: 200, body: { ...party, preset: after } };
  });
  res.status(result.status).json(result.body);
});

export default router;
