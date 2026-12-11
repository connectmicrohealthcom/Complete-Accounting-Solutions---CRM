import { Router, type IRouter } from "express";
import { and, desc, eq, getTableColumns, inArray } from "drizzle-orm";
import { accountingDocumentDraftsTable as drafts, accountsTable, counterpartiesTable, journalEntriesTable, journalLinesTable, taxCodesTable, db } from "@workspace/db";
import { assertOpenPeriod, audit, CLOSED_PERIOD_MESSAGE, ensureDefaultAccounts, isCalendarDate, parseLedgerAmount, type AccountingTransaction } from "../services/accounting";

import { requireAccountingAccess } from "../services/accounting-access";
import { calculateDocumentVat, formatMoney, moneyLimit, parseTaxRate } from "../services/document-vat";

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

  const taxCodeId = body.taxCodeId ?? null;
  const counterpartyId = body.counterpartyId ?? null;
  const taxMode = body.taxMode ?? "exclusive";
  const roundVat = body.roundVat ?? false;
  if ((taxCodeId !== null && !validId(taxCodeId)) || (counterpartyId !== null && !validId(counterpartyId)) ||
      (taxMode !== "inclusive" && taxMode !== "exclusive") || typeof roundVat !== "boolean") return null;

  let cents = 0n;
  const lines = [];
  for (const raw of rawLines) {
    if (!raw || typeof raw !== "object") return null;
    const description = text(raw.description, 240);
    const amount = parseLedgerAmount(raw.amount);
    if (!description || !amount || amount.minorUnits <= 0n) return null;
    cents += amount.minorUnits;
    lines.push({ description, amount: formatMoney(amount.minorUnits) });
  }
  if (cents >= moneyLimit) return null;
  return { kind, heading, partyName, counterpartyId, reference, documentDate, dueDate, lines, subtotal: formatMoney(cents), taxCodeId, taxMode, roundVat } as const;
}

function validId(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value > 0 && value <= 2147483647;
}

async function matchesParty(tx: AccountingTransaction, input: NonNullable<ReturnType<typeof parseDraft>>) {
  if (input.counterpartyId === null) return true;
  const [party] = await tx.select({ id: counterpartiesTable.id }).from(counterpartiesTable).where(and(
    eq(counterpartiesTable.id, input.counterpartyId),
    eq(counterpartiesTable.type, input.kind === "customer_invoice" ? "customer" : "vendor"),
    eq(counterpartiesTable.name, input.partyName),
  )).for("share");
  return !!party;
}

const partyError = { error: "Choose a saved customer or supplier that matches this document type and name." };

type DocumentAmounts = Pick<typeof drafts.$inferSelect, "taxCodeId" | "taxMode" | "lines">;

async function calculateTotals(tx: AccountingTransaction, document: DocumentAmounts) {
  const [taxCode] = document.taxCodeId === null ? [] : await tx.select().from(taxCodesTable)
    .where(and(eq(taxCodesTable.id, document.taxCodeId), eq(taxCodesTable.isActive, true))).for("share");
  const rate = taxCode ? parseTaxRate(taxCode.rate) : 0n;
  if (rate === null || (document.taxCodeId !== null && !taxCode)) return null;
  const amounts = document.lines.map((line) => parseLedgerAmount(line.amount)!.minorUnits);
  const { net, vat, total, requiresRounding } = calculateDocumentVat(amounts, rate, document.taxMode === "inclusive");
  if (total >= moneyLimit) return null;
  return { taxCode, totals: {
    net: formatMoney(net), vat: formatMoney(vat), total: formatMoney(total),
    rate: taxCode?.rate ?? "0", code: taxCode?.code ?? null, requiresRounding,
  } };
}

const taxError = { error: "Choose an active VAT code and check that the total is within the supported range." };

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
    if (!await matchesParty(tx, input)) return { status: 400, body: partyError };
    const amounts = await calculateTotals(tx, input);
    if (!amounts) return { status: 400, body: taxError };
    const [created] = await tx.insert(drafts).values({ ...input, totals: amounts.totals, requestKey, createdBy: actor })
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
    if (prior.journalEntryId) return { status: 409, body: { error: "This document has already been posted." } };
    if (prior.version !== version) return { status: 409, body: { error: "This draft changed. Reload it before saving." } };
    if (!await matchesParty(tx, input)) return { status: 400, body: partyError };
    const amounts = await calculateTotals(tx, input);
    if (!amounts) return { status: 400, body: taxError };
    const [updated] = await tx.update(drafts).set({ ...input, totals: amounts.totals, version: version + 1, updatedAt: new Date() })
      .where(and(eq(drafts.id, id), eq(drafts.version, version))).returning(publicColumns);
    await audit(tx, "update", "accounting_document_draft", id, prior, updated, req.session.staffId);
    return { status: 200, body: updated };
  });
  res.status(result.status).json(result.body);
});

router.post(`${path}/:id/post`, requireAccountingAccess("post_documents"), async (req, res) => {
  const id = Number(req.params.id);
  const { version, ledgerAccountId } = req.body ?? {};
  if (!validId(id) || !validId(version) || !validId(ledgerAccountId)) {
    res.status(400).json({ error: "Select the destination account and post the current revision." });
    return;
  }
  try {
    const result = await db.transaction(async (tx) => {
      const [draft] = await tx.select(publicColumns).from(drafts).where(eq(drafts.id, id)).for("update");
      if (!draft) return { status: 404, body: { error: "Draft not found." } };
      if (draft.journalEntryId) return { status: 200, body: draft };
      if (draft.version !== version) return { status: 409, body: { error: "This draft changed. Reload it before posting." } };
      await assertOpenPeriod(tx, draft.documentDate);
      await ensureDefaultAccounts(tx);
      const amounts = await calculateTotals(tx, draft);
      if (!amounts) return { status: 400, body: taxError };
      const { totals, taxCode } = amounts;
      if (draft.totals && (draft.totals.rate !== totals.rate || draft.totals.code !== totals.code)) {
        return { status: 409, body: { error: "The VAT code changed. Save the draft again to review the updated totals." } };
      }
      if (totals.requiresRounding && !draft.roundVat) {
        return { status: 400, body: { error: "VAT includes a fraction of a fils. Enable VAT rounding and review the draft before posting." } };
      }

      const invoice = draft.kind === "customer_invoice";
      const controlCode = invoice ? "1100" : "2000";
      const [control] = await tx.select().from(accountsTable).where(eq(accountsTable.code, controlCode)).for("share");
      const taxAccountId = invoice ? taxCode?.outputAccountId : taxCode?.inputAccountId;
      const accountIds = taxAccountId ? [ledgerAccountId, taxAccountId] : [ledgerAccountId];
      const selected = await tx.select().from(accountsTable).where(inArray(accountsTable.id, accountIds)).for("share");
      const ledger = selected.find((account) => account.id === ledgerAccountId);
      const taxAccount = selected.find((account) => account.id === taxAccountId);
      if (!control?.isActive || !ledger?.isActive || ledger.type !== (invoice ? "revenue" : "expense") ||
          (totals.vat !== "0.00" && (!taxAccount?.isActive || taxAccount.id === control.id ||
            taxAccount.type !== (invoice ? "liability" : "asset")))) {
        return { status: 400, body: { error: "Select an active revenue or expense account and check the VAT account mapping." } };
      }

      const actor = req.session.staffId;
      const [journal] = await tx.insert(journalEntriesTable).values({
        entryDate: draft.documentDate, description: `${draft.heading} · ${draft.partyName}`,
        referenceType: "accounting_document", referenceId: draft.id, source: "accounting_document", createdBy: actor,
      }).returning();
      const line = (accountId: number, amount: string, debit: boolean, description: string, code: string | null = null) => ({
        journalEntryId: journal.id, accountId, description,
        debit: debit ? amount : "0.00", credit: debit ? "0.00" : amount, taxCode: code,
      });
      const lines: Array<typeof journalLinesTable.$inferInsert> = [{
        ...line(control.id, totals.total, invoice, `${draft.partyName} · ${draft.reference ?? draft.heading}`),
        counterpartyId: draft.counterpartyId,
      }];
      if (totals.net !== "0.00") lines.push(line(ledger.id, totals.net, !invoice, draft.heading));
      if (taxAccount && totals.vat !== "0.00") {
        lines.push(line(taxAccount.id, totals.vat, !invoice, invoice ? "Output VAT" : "Input VAT", totals.code));
      }
      await tx.insert(journalLinesTable).values(lines);
      await audit(tx, "post", "journal_entry", journal.id, null, { ...journal, lines }, actor);
      const [posted] = await tx.update(drafts).set({ journalEntryId: journal.id, totals, updatedAt: new Date() })
        .where(eq(drafts.id, id)).returning(publicColumns);
      await audit(tx, "post", "accounting_document_draft", id, draft, posted, actor);
      return { status: 200, body: posted };
    });
    res.status(result.status).json(result.body);
  } catch (error) {
    if (!(error instanceof Error) || error.message !== "ACCOUNTING_PERIOD_CLOSED") throw error;
    res.status(409).json({ error: CLOSED_PERIOD_MESSAGE });
  }
});

export default router;
