import { randomUUID } from "node:crypto";
import { Router, type IRouter } from "express";
import { and, desc, eq, getTableColumns, isNull, sql } from "drizzle-orm";
import {
  accountingCreditsTable as credits, accountingDocumentDraftsTable as documents,
  accountingEInvoiceTestsTable as attempts, db, journalEntriesTable as journals, type EInvoiceTestPayload,
} from "@workspace/db";
import { audit, parseLedgerAmount } from "../services/accounting";
import { requireAccountingAccess } from "../services/accounting-access";
import { formatMoney } from "../services/document-vat";

const router: IRouter = Router();
const root = "/accounting/einvoice-test";
const path = `${root}/documents/:id`;
const manage = requireAccountingAccess("post_documents");
const { requestKey: _requestKey, outcome: _outcome, ...visible } = getTableColumns(attempts);
const seller = { name: "Sample Salon LLC", address: "Test Address 1, Dubai", testIdentifier: "TEST-SELLER" };
const buyer = { name: "Sample Business LLC", address: "Test Address 2, Dubai", testIdentifier: "TEST-BUYER" };
const enabled = () => process.env.NODE_ENV === "test" ||
  (process.env.NODE_ENV === "development" && process.env.ACCOUNTING_EINVOICE_TEST_MODE === "true");

function validId(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value > 0 && value <= 2147483647;
}

router.get(root, (_req, res) => { res.json({ enabled: enabled() }); });

router.use(root, (_req, res, next) => {
  if (!enabled()) { res.status(404).json({ error: "The e-invoicing test workspace is unavailable." }); return; }
  next();
});

router.get(path, manage, async (req, res) => {
  const id = Number(req.params.id);
  if (!validId(id)) { res.status(400).json({ error: "Choose a valid invoice." }); return; }
  const rows = await db.select(visible).from(attempts).where(eq(attempts.documentId, id)).orderBy(desc(attempts.id)).limit(50);
  res.json(rows);
});

router.post(path, manage, async (req, res) => {
  const id = Number(req.params.id);
  const { creditId = null, outcome, requestKey } = req.body ?? {};
  if (!validId(id) || (creditId !== null && !validId(creditId)) || (outcome !== "accept" && outcome !== "reject") ||
      typeof requestKey !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(requestKey)) {
    res.status(400).json({ error: "Choose an invoice or credit and a test response." }); return;
  }
  const actor = req.session.staffId!;
  const result = await db.transaction(async (tx) => {
    const [document] = await tx.select().from(documents).where(eq(documents.id, id)).for("update");
    if (!document || document.kind !== "customer_invoice" || !document.journalEntryId || !document.totals) {
      return { status: 400, body: { error: "Post a customer invoice before testing e-invoicing." } };
    }
    await tx.execute(sql`SELECT pg_advisory_xact_lock(1128354570, hashtext(${requestKey.toLowerCase()}))`);
    const [prior] = await tx.select().from(attempts).where(eq(attempts.requestKey, requestKey));
    if (prior) {
      if (prior.documentId !== id || prior.creditId !== creditId || prior.outcome !== outcome || prior.createdBy !== actor) {
        return { status: 409, body: { error: "This request key belongs to a different test submission." } };
      }
      const { requestKey: _key, outcome: _choice, ...body } = prior;
      return { status: 200, body };
    }
    const [credit] = creditId === null ? [] : await tx.select({ value: credits, journal: journals }).from(credits)
      .innerJoin(journals, eq(credits.journalEntryId, journals.id))
      .where(and(eq(credits.id, creditId), eq(credits.documentId, id), eq(credits.purpose, "credit"))).for("share", { of: journals });
    if (creditId !== null && credit?.journal.status !== "posted") {
      return { status: 400, body: { error: "Choose a posted credit for this invoice." } };
    }
    const [original] = await tx.select({ status: journals.status }).from(journals)
      .where(eq(journals.id, document.journalEntryId)).for("share");
    if (original?.status !== "posted") {
      return { status: 409, body: { error: "The original invoice is no longer posted." } };
    }
    const [accepted] = await tx.select({ id: attempts.id }).from(attempts).where(and(
      eq(attempts.documentId, id), creditId === null ? isNull(attempts.creditId) : eq(attempts.creditId, creditId),
      eq(attempts.status, "accepted"),
    )).limit(1);
    if (accepted) {
      return { status: 409, body: { error: "The test provider already accepted this document." } };
    }
    const invoiceNumber = `TEST-INV-${id}`;
    let payload: EInvoiceTestPayload = {
      number: invoiceNumber, kind: "invoice", originalInvoiceNumber: null, issuedOn: document.documentDate, currency: "AED",
      seller, buyer, net: document.totals.net, vat: document.totals.vat, gross: document.totals.total, vatCode: document.totals.code,
      reason: null, lines: document.lines.map((line) => ({ description: line.description, enteredAmount: line.amount })),
    };

    if (credit) {
      const [invoiceAcceptance] = await tx.select({ id: attempts.id }).from(attempts)
        .where(and(eq(attempts.documentId, id), isNull(attempts.creditId), eq(attempts.status, "accepted"))).limit(1);
      if (!invoiceAcceptance) return { status: 409, body: { error: "Get a test acceptance for the original invoice first." } };
      const gross = parseLedgerAmount(credit.value.amount)!.minorUnits;
      const vat = parseLedgerAmount(credit.value.vat)!.minorUnits;
      payload = {
        ...payload, number: `TEST-CN-${creditId}`, kind: "credit_note", originalInvoiceNumber: invoiceNumber, issuedOn: credit.journal.entryDate,
        net: formatMoney(gross - vat), vat: credit.value.vat, gross: credit.value.amount, reason: credit.value.reason,
        lines: [{ description: "Adjustment against original invoice", enteredAmount: credit.value.amount }],
      };
    }

    const net = parseLedgerAmount(payload.net);
    const vat = parseLedgerAmount(payload.vat);
    const gross = parseLedgerAmount(payload.gross);
    const valid = net !== null && vat !== null && gross !== null && gross.minorUnits > 0n && net.minorUnits + vat.minorUnits === gross.minorUnits;
    const status = outcome === "accept" && valid ? "accepted" : "rejected";
    const message = !valid ? "Test provider rejected inconsistent amounts." : status === "accepted"
      ? "Test provider accepted the document." : "Simulated provider rejection. You can retry the test.";
    const [attempt] = await tx.insert(attempts).values({
      requestKey, documentId: id, creditId, outcome, payload, status, message, reference: `MOCK-${randomUUID()}`, createdBy: actor,
    }).returning(visible);
    await audit(tx, "test_submission", "accounting_einvoice_test", attempt.id, null,
      { documentId: id, creditId, status, reference: attempt.reference }, actor);
    return { status: 201, body: attempt };
  });
  res.status(result.status).json(result.body);
});

export default router;
