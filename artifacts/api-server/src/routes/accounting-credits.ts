import { Router, type IRouter } from "express";
import { and, desc, eq, getTableColumns, sql } from "drizzle-orm";
import {
  accountingCreditsTable as credits, accountingDocumentDraftsTable as drafts, accountsTable,
  db, journalEntriesTable as journals, journalLinesTable as lines,
} from "@workspace/db";
import { requireAccountingAccess } from "../services/accounting-access";
import { assertOpenPeriod, audit, CLOSED_PERIOD_MESSAGE, isCalendarDate, parseLedgerAmount } from "../services/accounting";
import { lockPaymentSource, openPaymentBalances, PaymentError } from "../services/accounting-payments";
import { formatMoney } from "../services/document-vat";

const router: IRouter = Router();
const path = "/accounting/document-drafts/:id/credits";
const { requestKey: _requestKey, ...fields } = getTableColumns(credits);

function documentId(value: unknown) {
  return typeof value === "string" && /^\d+$/.test(value) && Number(value) > 0 && Number(value) <= 2147483647 ? Number(value) : null;
}

router.get(path, async (req, res) => {
  const id = documentId(req.params.id);
  if (!id) { res.status(400).json({ error: "Select a valid document." }); return; }
  const rows = await db.select({ ...fields, date: journals.entryDate, status: journals.status })
    .from(credits).innerJoin(journals, eq(credits.journalEntryId, journals.id))
    .where(eq(credits.documentId, id)).orderBy(desc(journals.entryDate), desc(credits.id));
  res.json(rows);
});

router.post(path, requireAccountingAccess("post_credits"), async (req, res) => {
  const id = documentId(req.params.id);
  const { date, requestKey } = req.body ?? {};
  const reason = typeof req.body?.reason === "string" ? req.body.reason.trim() : "";
  const amount = parseLedgerAmount(req.body?.amount);
  if (!id || !isCalendarDate(date) || !reason || reason.length > 240 || !amount || amount.minorUnits <= 0n ||
      typeof requestKey !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(requestKey)) {
    res.status(400).json({ error: "Enter a date, a positive AED credit amount and a reason." });
    return;
  }

  const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Dubai" }).format(new Date());
  if (date > today) { res.status(400).json({ error: "Choose today or an earlier date." }); return; }

  const actor = req.session.staffId!;
  try {
    const result = await db.transaction(async (tx) => {
      const [document] = await tx.select().from(drafts).where(eq(drafts.id, id));
      if (!document?.journalEntryId || !document.totals) throw new PaymentError("Post the original document before adding a credit.");
      const invoice = document.kind === "customer_invoice";
      const originalLines = await tx.select({ line: lines, code: accountsTable.code, type: accountsTable.type })
        .from(lines).innerJoin(accountsTable, eq(lines.accountId, accountsTable.id))
        .where(eq(lines.journalEntryId, document.journalEntryId));
      const source = originalLines.find((row) => row.code === (invoice ? "1100" : "2000"))?.line;
      if (!source) throw new PaymentError("The original document has no receivable or payable line.");
      await lockPaymentSource(tx, source.id);
      await tx.execute(sql`SELECT pg_advisory_xact_lock(1128354561, hashtext(${requestKey.toLowerCase()}))`);

      const [prior] = await tx.select({ ...fields, date: journals.entryDate })
        .from(credits).innerJoin(journals, eq(credits.journalEntryId, journals.id))
        .where(eq(credits.requestKey, requestKey));
      if (prior) {
        if (prior.documentId !== id || prior.createdBy !== actor || prior.date !== date ||
            parseLedgerAmount(prior.amount)?.minorUnits !== amount.minorUnits || prior.reason !== reason) {
          throw new PaymentError("This request key already belongs to a different credit.");
        }
        return { status: 200, credit: prior };
      }

      const [balance] = await openPaymentBalances(tx, source.id);
      if (!balance) throw new PaymentError("The document has no eligible outstanding balance.");
      if (date < balance.date) throw new PaymentError("Choose a date on or after the original posting.", 400);
      if (amount.minorUnits > parseLedgerAmount(balance.available)!.minorUnits) {
        throw new PaymentError("The credit exceeds the outstanding amount available after any pending payments.");
      }
      await assertOpenPeriod(tx, date);

      const gross = parseLedgerAmount(balance.original)!.minorUnits;
      const originalVat = parseLedgerAmount(document.totals.vat)!.minorUnits;
      const alreadyCredited = parseLedgerAmount(balance.credited)!.minorUnits;
      const [priorVat] = await tx.select({ sum: sql<string>`COALESCE(SUM(${credits.vat}), 0.00)` }).from(credits)
        .innerJoin(journals, eq(journals.id, credits.journalEntryId))
        .where(and(eq(credits.sourceLineId, source.id), eq(journals.status, "posted")));
      const accumulatedVat = parseLedgerAmount(priorVat.sum)!.minorUnits;
      const roundedVat = ((alreadyCredited + amount.minorUnits) * originalVat * 2n + gross) / (gross * 2n);
      const vat = roundedVat - accumulatedVat;
      const net = amount.minorUnits - vat;
      const revenueOrExpense = originalLines.find((row) => row.type === (invoice ? "revenue" : "expense"))?.line;
      const tax = originalLines.find((row) => row.line.taxCode !== null)?.line;
      if (vat < 0n || net < 0n || (vat > 0n && !tax) || (net > 0n && !revenueOrExpense)) {
        throw new PaymentError("The VAT and ledger amounts on the original document need review.");
      }
      const [posting] = await tx.insert(journals).values({
        entryDate: date, description: `Credit for ${document.heading} #${id} · ${reason}`,
        referenceType: "accounting_credit", referenceId: id, source: "accounting_credit", createdBy: actor,
      }).returning();
      const addLine = (original: typeof source, cents: bigint, debit: boolean) => ({
        journalEntryId: posting.id, accountId: original.accountId, description: reason, taxCode: original.taxCode,
        debit: debit ? formatMoney(cents) : "0.00", credit: debit ? "0.00" : formatMoney(cents),
      });
      const postingLines = [addLine(source, amount.minorUnits, !invoice)];
      if (net > 0n && revenueOrExpense) postingLines.push(addLine(revenueOrExpense, net, invoice));
      if (vat > 0n && tax) postingLines.push(addLine(tax, vat, invoice));
      await tx.insert(lines).values(postingLines);
      const [credit] = await tx.insert(credits).values({
        requestKey, documentId: id, sourceLineId: source.id, journalEntryId: posting.id,
        amount: formatMoney(amount.minorUnits), vat: formatMoney(vat), reason, createdBy: actor,
      }).returning(fields);
      await audit(tx, "post", "accounting_credit", credit.id, null, { ...credit, date }, actor);
      return { status: 201, credit: { ...credit, date } };
    });
    res.status(result.status).json(result.credit);
  } catch (error) {
    if (error instanceof PaymentError) { res.status(error.status).json({ error: error.message }); return; }
    if (error instanceof Error && error.message === "ACCOUNTING_PERIOD_CLOSED") {
      res.status(409).json({ error: CLOSED_PERIOD_MESSAGE }); return;
    }
    throw error;
  }
});

export default router;
