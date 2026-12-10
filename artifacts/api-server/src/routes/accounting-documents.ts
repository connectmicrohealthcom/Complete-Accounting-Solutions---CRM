import { Router, type IRouter } from "express";
import { and, desc, eq, getTableColumns } from "drizzle-orm";
import { accountingDocumentDraftsTable as drafts, db } from "@workspace/db";
import { audit, isCalendarDate, parseLedgerAmount } from "../services/accounting";

const router: IRouter = Router();
const path = "/accounting/document-drafts";
const { requestKey: _requestKey, ...publicColumns } = getTableColumns(drafts);

function text(value: unknown, maximum: number) {
  if (typeof value !== "string") return null;
  const normalized = value.trim();
  return normalized && normalized.length <= maximum ? normalized : null;
}

function parseDraft(body: Record<string, unknown>) {
  const { kind, documentDate, dueDate: rawDueDate, lines: rawLines } = body;
  const heading = text(body.heading, 80);
  const partyName = text(body.partyName, 160);
  const reference = text(body.reference, 100);
  const dueDate = rawDueDate === "" || rawDueDate == null ? null : rawDueDate;
  if ((kind !== "customer_invoice" && kind !== "supplier_bill") || !heading || !partyName ||
      !isCalendarDate(documentDate) || (dueDate !== null && (!isCalendarDate(dueDate) || dueDate < documentDate)) ||
      (body.reference != null && body.reference !== "" && !reference) ||
      !Array.isArray(rawLines) || rawLines.length < 1 || rawLines.length > 50) return null;

  let cents = 0n;
  const lines = [];
  for (const raw of rawLines) {
    if (!raw || typeof raw !== "object") return null;
    const description = text(raw.description, 240);
    const amount = parseLedgerAmount(raw.amount);
    if (!description || !amount || amount.minorUnits <= 0n) return null;
    cents += amount.minorUnits;
    lines.push({ description, amount: `${amount.minorUnits / 100n}.${(amount.minorUnits % 100n).toString().padStart(2, "0")}` });
  }
  if (cents >= 10n ** 18n) return null;
  const subtotal = `${cents / 100n}.${(cents % 100n).toString().padStart(2, "0")}`;
  return { kind, heading, partyName, reference, documentDate, dueDate, lines, subtotal } as const;
}

const inputError = "Enter a heading, customer or supplier, document date, and up to 50 positive line amounts with two decimals. Due dates must be on or after the document date.";

router.get(path, async (_req, res) => {
  res.json(await db.select(publicColumns).from(drafts).orderBy(desc(drafts.updatedAt), desc(drafts.id)));
});

router.post(path, async (req, res) => {
  const input = parseDraft(req.body ?? {});
  const requestKey = req.body?.requestKey;
  if (!input || typeof requestKey !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(requestKey)) {
    res.status(400).json({ error: inputError });
    return;
  }

  const actor = req.session.staffId!;
  const result = await db.transaction(async (tx) => {
    const [created] = await tx.insert(drafts).values({ ...input, requestKey, createdBy: actor })
      .onConflictDoNothing({ target: drafts.requestKey }).returning(publicColumns);
    if (created) {
      await audit(tx, "create", "accounting_document_draft", created.id, null, created, actor);
      return { status: 201, body: created };
    }
    const [prior] = await tx.select(publicColumns).from(drafts).where(eq(drafts.requestKey, requestKey));
    const { lines, ...fields } = input;
    if (!prior || prior.createdBy !== actor ||
        Object.entries(fields).some(([key, value]) => prior[key as keyof typeof fields] !== value) ||
        prior.lines.length !== lines.length ||
        lines.some((line, index) => line.description !== prior.lines[index].description || line.amount !== prior.lines[index].amount)) {
      return { status: 409, body: { error: "This request was already used for a different draft. Refresh to check whether it was saved." } };
    }
    return { status: 200, body: prior };
  });
  res.status(result.status).json(result.body);
});

router.put(`${path}/:id`, async (req, res) => {
  const id = Number(req.params.id);
  const version = req.body?.version;
  const input = parseDraft(req.body ?? {});
  if (!input || !Number.isInteger(id) || id <= 0 || id > 2147483647 ||
      !Number.isInteger(version) || version <= 0 || version >= 2147483647) {
    res.status(400).json({ error: inputError });
    return;
  }

  const result = await db.transaction(async (tx) => {
    const [prior] = await tx.select(publicColumns).from(drafts).where(eq(drafts.id, id)).for("update");
    if (!prior) return { status: 404, body: { error: "Draft not found." } };
    if (prior.version !== version) return { status: 409, body: { error: "This draft changed. Reload it before saving." } };
    const [updated] = await tx.update(drafts).set({ ...input, version: version + 1, updatedAt: new Date() })
      .where(and(eq(drafts.id, id), eq(drafts.version, version))).returning(publicColumns);
    await audit(tx, "update", "accounting_document_draft", id, prior, updated, req.session.staffId);
    return { status: 200, body: updated };
  });
  res.status(result.status).json(result.body);
});

export default router;
