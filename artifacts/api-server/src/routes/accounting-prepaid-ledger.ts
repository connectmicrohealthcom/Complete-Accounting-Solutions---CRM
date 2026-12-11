import { randomUUID } from "node:crypto";
import { Router, type IRouter, type Response } from "express";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import {
  accountingPrepaidBalancesTable as balances, accountingPrepaidMovementsTable as movements,
  accountingCreditsTable as credits, accountingDocumentDraftsTable as documents, counterpartiesTable, accountsTable, clientsTable, giftCardsTable, walletTransactionsTable, db, journalEntriesTable as journals, journalLinesTable as lines, prepaidKinds,
} from "@workspace/db";
import { assertOpenPeriod, audit, CLOSED_PERIOD_MESSAGE, ensureDefaultAccounts, isCalendarDate, parseLedgerAmount } from "../services/accounting";
import { requireAccountingAccess } from "../services/accounting-access";
import { openPaymentBalances, PaymentError, paymentFundsAccounts } from "../services/accounting-payments";
import { formatMoney } from "../services/document-vat";

const router: IRouter = Router();
const path = "/accounting/prepaid-ledger";
const liabilityCodes = { deposit: "2400", gift_card: "2200", wallet: "2300", package: "2410", membership: "2420" } as const;
router.use(path, requireAccountingAccess("manage_prepaid_balances"));

function validId(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value > 0 && value <= 2147483647;
}

function label(value: unknown, limit: number) {
  if (typeof value !== "string") return "";
  const normalized = value.trim();
  return normalized.length <= limit ? normalized : "";
}

function handleError(error: unknown, res: Response) {
  if (error instanceof PaymentError) { res.status(error.status).json({ error: error.message }); return; }
  if (error instanceof Error && error.message === "ACCOUNTING_PERIOD_CLOSED") {
    res.status(409).json({ error: CLOSED_PERIOD_MESSAGE }); return;
  }
  throw error;
}

router.get(path, async (_req, res) => {
  const result = await db.execute(sql`
    SELECT prepaid.id, prepaid.kind, prepaid.reference, prepaid.customer_name AS "customerName",
      prepaid.counterparty_id AS "counterpartyId", prepaid.original_amount AS "originalAmount", prepaid.expiry_date AS "expiryDate", entry.entry_date AS date,
      prepaid.journal_entry_id AS "journalEntryId",
      prepaid.original_amount - COALESCE(changes.used, 0) AS remaining
    FROM cas_private.accounting_prepaid_balances prepaid
    JOIN journal_entries entry ON entry.id = prepaid.journal_entry_id
    LEFT JOIN LATERAL (
      SELECT SUM(change.amount) AS used
      FROM cas_private.accounting_prepaid_movements change
      JOIN journal_entries txn ON txn.id = change.journal_entry_id
      WHERE change.balance_id = prepaid.id AND txn.status = 'posted'
    ) changes ON true
    WHERE entry.status = 'posted'
    ORDER BY entry.entry_date DESC, prepaid.id DESC
  `);
  const [funds, customers] = await Promise.all([
    paymentFundsAccounts(db),
    db.select({ id: counterpartiesTable.id, name: counterpartiesTable.name }).from(counterpartiesTable)
      .where(eq(counterpartiesTable.type, "customer")).orderBy(counterpartiesTable.name),
  ]);
  res.json({ customers, balances: result.rows, funds: funds.filter((account) => account.code !== "1010") });
});

router.post(path, async (req, res) => {
  const { kind, date, expiryDate: rawExpiry, fundsAccountId, counterpartyId = null, confirmed } = req.body ?? {};
  const reference = label(req.body?.reference, 100);
  const customerName = label(req.body?.customerName, 160);
  const amount = parseLedgerAmount(req.body?.amount);
  const expiryDate = rawExpiry || null;
  if ((counterpartyId !== null && !validId(counterpartyId)) || !prepaidKinds.includes(kind) || !reference || !customerName || !validId(fundsAccountId) ||
      !amount || amount.minorUnits <= 0n || !isCalendarDate(date) ||
      (expiryDate !== null && (!isCalendarDate(expiryDate) || expiryDate < date)) || confirmed !== true) {
    res.status(400).json({ error: "Enter the customer, source reference, received amount, payment account and valid dates." });
    return;
  }
  const actor = req.session.staffId!;
  const ref = reference.toUpperCase();
  const prepaidKind = kind as (typeof prepaidKinds)[number];
  try {
    const result = await db.transaction(async (tx) => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(1128354566, hashtext(${kind + ":" + ref}))`);
      const [prior] = await tx.select({ record: balances, date: journals.entryDate, actor: journals.createdBy, status: journals.status })
        .from(balances).innerJoin(journals, eq(journals.id, balances.journalEntryId))
        .where(and(eq(balances.kind, kind), eq(balances.reference, ref)));
      if (prior) {
        const [fundsLine] = await tx.select({ accountId: lines.accountId }).from(lines)
          .where(and(eq(lines.journalEntryId, prior.record.journalEntryId), sql`${lines.debit} > 0`));
        if (prior.actor === actor && prior.status === "posted" && prior.date === date && prior.record.expiryDate === expiryDate &&
            prior.record.customerName === customerName && prior.record.counterpartyId === counterpartyId && prior.record.originalAmount === formatMoney(amount.minorUnits) &&
            fundsLine?.accountId === fundsAccountId) return { status: 200, id: prior.record.id };
        throw new PaymentError("This prepaid reference has already been recorded.");
      }
      if (counterpartyId !== null) {
        const [customer] = await tx.select({ id: counterpartiesTable.id }).from(counterpartiesTable).where(and(
          eq(counterpartiesTable.id, counterpartyId), eq(counterpartiesTable.type, "customer"), eq(counterpartiesTable.name, customerName),
        )).for("share");
        if (!customer) throw new PaymentError("Choose a saved customer matching the entered name.", 400);
      }
      await assertOpenPeriod(tx, date);
      await ensureDefaultAccounts(tx);
      const funds = (await paymentFundsAccounts(tx)).find((account) => account.id === fundsAccountId && account.code !== "1010");
      const [liability] = await tx.select({ id: accountsTable.id }).from(accountsTable)
        .where(and(eq(accountsTable.code, liabilityCodes[prepaidKind]), eq(accountsTable.type, "liability"), eq(accountsTable.isActive, true)));
      if (!funds || !liability) throw new PaymentError("The cash, bank or liability account is unavailable.");
      const [journal] = await tx.insert(journals).values({
        entryDate: date, description: `Prepaid ${kind} · ${ref} · ${customerName}`,
        referenceType: "accounting_prepaid_balance", source: "prepaid", createdBy: actor,
      }).returning();
      const value = formatMoney(amount.minorUnits);
      await tx.insert(lines).values([
        { journalEntryId: journal.id, accountId: funds.id, debit: value },
        { journalEntryId: journal.id, accountId: liability.id, credit: value },
      ]);
      const [created] = await tx.insert(balances).values({
        kind, reference: ref, customerName, counterpartyId, originalAmount: value, liabilityAccountId: liability.id, journalEntryId: journal.id, expiryDate,
      }).returning();
      await audit(tx, "post", "accounting_prepaid_balance", created.id, null, created, actor);
      return { status: 201, id: created.id };
    });
    res.status(result.status).json({ id: result.id });
  } catch (error) { handleError(error, res); }
});

router.get(`${path}/:id/movements`, async (req, res) => {
  const id = Number(req.params.id);
  if (!validId(id)) { res.status(400).json({ error: "Choose a prepaid balance." }); return; }
  res.json(await db.select({ id: movements.id, movement: movements.movement, amount: movements.amount,
    journalEntryId: movements.journalEntryId, date: journals.entryDate, description: journals.description, status: journals.status })
    .from(movements).innerJoin(journals, eq(journals.id, movements.journalEntryId))
    .where(eq(movements.balanceId, id)).orderBy(desc(journals.entryDate), desc(movements.id)));
});

router.post(`${path}/:id/movements`, async (req, res) => {
  const id = Number(req.params.id);
  const { date, movement, accountId, requestKey, confirmed } = req.body ?? {};
  const reason = label(req.body?.reason, 180);
  const amount = parseLedgerAmount(req.body?.amount);
  if (!validId(id) || !isCalendarDate(date) || !validId(accountId) || !amount || amount.minorUnits <= 0n ||
      !reason || confirmed !== true || (movement !== "use" && movement !== "refund" && movement !== "expiry") ||
      typeof requestKey !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(requestKey)) {
    res.status(400).json({ error: "Confirm the amount, date, reason and approved ledger account." }); return;
  }

  const actor = req.session.staffId!;
  const description = `Prepaid ${movement} · ${reason}`;
  const value = formatMoney(amount.minorUnits);
  try {
    const result = await db.transaction(async (tx) => {
      const [source] = await tx.select({ kind: balances.kind, operationalSaleId: balances.operationalSaleId }).from(balances).where(eq(balances.id, id));
      let gift: typeof giftCardsTable.$inferSelect | undefined;
      let wallet: string | undefined;
      if (source?.kind === "gift_card" && source.operationalSaleId !== null) {
        const [owner] = await tx.select({ clientId: giftCardsTable.clientId }).from(giftCardsTable).where(eq(giftCardsTable.id, source.operationalSaleId));
        if (!owner) throw new PaymentError("The linked gift card is missing.");
        const [client] = await tx.select({ walletBalance: clientsTable.walletBalance }).from(clientsTable).where(eq(clientsTable.id, owner.clientId)).for("update");
        [gift] = await tx.select().from(giftCardsTable).where(eq(giftCardsTable.id, source.operationalSaleId)).for("update");
        if (!client || !gift) throw new PaymentError("The linked gift card or wallet is missing.");
        wallet = client.walletBalance;
      }
      const [balance] = await tx.select({ record: balances, date: journals.entryDate, status: journals.status })
        .from(balances).innerJoin(journals, eq(journals.id, balances.journalEntryId))
        .where(eq(balances.id, id)).for("update", { of: journals });
      if (!balance) throw new PaymentError("Prepaid balance not found.", 404);
      await tx.execute(sql`SELECT pg_advisory_xact_lock(1128354567, hashtext(${requestKey.toLowerCase()}))`);
      const [prior] = await tx.select({ record: movements, date: journals.entryDate, description: journals.description, actor: journals.createdBy })
        .from(movements).innerJoin(journals, eq(journals.id, movements.journalEntryId)).where(eq(movements.requestKey, requestKey));
      if (prior) {
        const [credit] = await tx.select({ id: lines.accountId }).from(lines)
          .where(and(eq(lines.journalEntryId, prior.record.journalEntryId), sql`${lines.credit} > 0`));
        if (prior.actor === actor && prior.record.balanceId === id && prior.record.movement === movement &&
            prior.date === date && prior.description === description && prior.record.amount === value && credit?.id === accountId) {
          return { status: 200, id: prior.record.id };
        }
        throw new PaymentError("This request key already belongs to another prepaid change.");
      }
      if (balance.status !== "posted" || date < balance.date) throw new PaymentError("Choose an active balance and a date after receipt.");
      if (movement === "expiry" && (!balance.record.expiryDate || date <= balance.record.expiryDate)) {
        throw new PaymentError("Record an expiry after the agreed expiry date.");
      }
      if (movement === "use" && balance.record.expiryDate && date > balance.record.expiryDate) {
        throw new PaymentError("This balance was past its expiry date when used.");
      }
      const [usage] = await tx.select({ used: sql<string>`COALESCE(SUM(${movements.amount}), 0)` }).from(movements)
        .innerJoin(journals, eq(journals.id, movements.journalEntryId))
        .where(and(eq(movements.balanceId, id), eq(journals.status, "posted")));
      const remaining = parseLedgerAmount(balance.record.originalAmount)!.minorUnits - parseLedgerAmount(usage.used)!.minorUnits;
      if (amount.minorUnits > remaining) throw new PaymentError("This amount exceeds the outstanding prepaid balance.");
      if (balance.record.operationalSaleId !== null && (movement === "use" || amount.minorUnits !== remaining)) {
        throw new PaymentError("Record use from the salon workflow. A refund or expiry here closes the remaining balance.");
      }
      if (movement === "expiry" && amount.minorUnits !== remaining) throw new PaymentError("Record expiry for the full remaining balance.");
      await assertOpenPeriod(tx, date);
      const [account] = await tx.select().from(accountsTable).where(and(eq(accountsTable.id, accountId), eq(accountsTable.isActive, true)));
      const valid = movement === "refund"
        ? (await paymentFundsAccounts(tx)).some((funds) => funds.id === accountId && funds.code !== "1010")
        : account?.type === "revenue" || (movement === "expiry" && account?.type === "liability");
      if (!valid || accountId === balance.record.liabilityAccountId) throw new PaymentError("Choose the approved account for this change.");
      if (gift && wallet !== undefined) {
        const face = parseLedgerAmount(gift.remainingBalance)!.minorUnits;
        const available = parseLedgerAmount(wallet)!.minorUnits;
        if (gift.status !== "active" || face <= 0n || face > available) {
          throw new PaymentError("The linked wallet and gift card balances need review.");
        }
        const newBalance = formatMoney(available - face);
        await tx.update(giftCardsTable).set({ remainingBalance: "0.00", status: movement === "expiry" ? "expired" : "refunded" })
          .where(eq(giftCardsTable.id, gift.id));
        await tx.update(clientsTable).set({ walletBalance: newBalance }).where(eq(clientsTable.id, gift.clientId));
        await tx.insert(walletTransactionsTable).values({
          clientId: gift.clientId, type: "debit", amount: formatMoney(face), balanceAfter: newBalance,
          description, referenceType: "gift_card", referenceId: gift.id,
        });
      }
      const [journal] = await tx.insert(journals).values({
        entryDate: date, description, referenceType: "accounting_prepaid_movement", referenceId: id, source: "prepaid", createdBy: actor,
      }).returning();
      await tx.insert(lines).values([
        { journalEntryId: journal.id, accountId: balance.record.liabilityAccountId, debit: value },
        { journalEntryId: journal.id, accountId, credit: value },
      ]);
      const [created] = await tx.insert(movements).values({ requestKey, balanceId: id, movement, amount: value, journalEntryId: journal.id }).returning();
      await audit(tx, "post", "accounting_prepaid_movement", created.id, null, created, actor);
      return { status: 201, id: created.id };
    });
    res.status(result.status).json({ id: result.id });
  } catch (error) { handleError(error, res); }
});

router.get(`${path}/:id/invoices`, async (req, res) => {
  const id = Number(req.params.id);
  if (!validId(id)) { res.status(400).json({ error: "Choose a prepaid balance." }); return; }
  const [prepaid] = await db.select().from(balances).where(eq(balances.id, id));
  if (!prepaid || prepaid.kind !== "deposit" || prepaid.counterpartyId === null) { res.json([]); return; }
  const invoices = await db.select({ id: documents.id, heading: documents.heading, journalId: documents.journalEntryId, date: documents.documentDate })
    .from(documents).where(and(eq(documents.counterpartyId, prepaid.counterpartyId), eq(documents.kind, "customer_invoice")));
  const byJournal = new Map(invoices.map((invoice) => [invoice.journalId, invoice]));
  const journalIds = invoices.flatMap((invoice) => invoice.journalId === null ? [] : [invoice.journalId]);
  if (!journalIds.length) { res.json([]); return; }
  const sourceIds = await db.select({ id: lines.id }).from(lines).innerJoin(accountsTable, eq(accountsTable.id, lines.accountId))
    .where(and(eq(accountsTable.code, "1100"), inArray(lines.journalEntryId, journalIds)));
  res.json((await openPaymentBalances(db, sourceIds.map((line) => line.id))).flatMap((row) => {
    const invoice = byJournal.get(row.journalId);
    return invoice && parseLedgerAmount(row.available)!.minorUnits > 0n ? [{ ...invoice, available: row.available }] : [];
  }));
});

router.post(`${path}/:id/apply`, async (req, res) => {
  const id = Number(req.params.id);
  const { invoiceId, date, requestKey, confirmed } = req.body ?? {};
  const amount = parseLedgerAmount(req.body?.amount);
  if (!validId(id) || !validId(invoiceId) || !isCalendarDate(date) || !amount || amount.minorUnits <= 0n || confirmed !== true ||
      typeof requestKey !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(requestKey)) {
    res.status(400).json({ error: "Choose an invoice, confirm the amount and enter the application date." }); return;
  }
  const actor = req.session.staffId!;
  const value = formatMoney(amount.minorUnits);
  try {
    const result = await db.transaction(async (tx) => {
      const [prepaid] = await tx.select().from(balances).where(eq(balances.id, id));
      const [invoice] = await tx.select().from(documents).where(eq(documents.id, invoiceId));
      if (!prepaid || prepaid.kind !== "deposit" || prepaid.counterpartyId === null || !invoice?.journalEntryId ||
          invoice.kind !== "customer_invoice" || invoice.counterpartyId !== prepaid.counterpartyId) {
        throw new PaymentError("Choose a deposit and an invoice linked to the same saved customer.", 400);
      }
      const originals = await tx.select().from(journals)
        .where(inArray(journals.id, [prepaid.journalEntryId, invoice.journalEntryId])).orderBy(journals.id).for("update");
      await tx.execute(sql`SELECT pg_advisory_xact_lock(1128354567, hashtext(${requestKey.toLowerCase()}))`);
      const [prior] = await tx.select({ record: movements, date: journals.entryDate, actor: journals.createdBy, invoiceId: credits.documentId })
        .from(movements).innerJoin(journals, eq(journals.id, movements.journalEntryId))
        .leftJoin(credits, eq(credits.journalEntryId, journals.id)).where(eq(movements.requestKey, requestKey));
      if (prior) {
        if (prior.actor === actor && prior.record.balanceId === id && prior.record.movement === "apply" &&
            prior.date === date && prior.invoiceId === invoiceId && prior.record.amount === value) return { status: 200, id: prior.record.id };
        throw new PaymentError("This request key already belongs to another prepaid change.");
      }
      if (originals.length !== 2 || originals.some((entry) => entry.status !== "posted" || entry.entryDate > date)) {
        throw new PaymentError("Choose posted entries and a date on or after both postings.");
      }
      const [current] = await tx.select({ expiryDate: balances.expiryDate }).from(balances).where(eq(balances.id, id));
      if (current.expiryDate && date > current.expiryDate) throw new PaymentError("This deposit has expired.");
      const [control] = await tx.select({ id: lines.id, accountId: lines.accountId }).from(lines)
        .innerJoin(accountsTable, eq(accountsTable.id, lines.accountId)).where(and(
          eq(lines.journalEntryId, invoice.journalEntryId), eq(accountsTable.code, "1100"),
        ));
      const [open] = control ? await openPaymentBalances(tx, control.id) : [];
      const max = open && parseLedgerAmount(open.available);
      if (!control || !max || amount.minorUnits > max.minorUnits) throw new PaymentError("This amount exceeds the invoice balance after pending payments.");
      const [used] = await tx.select({ amount: sql<string>`COALESCE(SUM(${movements.amount}), 0)` }).from(movements)
        .innerJoin(journals, eq(journals.id, movements.journalEntryId))
        .where(and(eq(movements.balanceId, id), eq(journals.status, "posted")));
      if (amount.minorUnits + parseLedgerAmount(used.amount)!.minorUnits > parseLedgerAmount(prepaid.originalAmount)!.minorUnits) {
        throw new PaymentError("This amount exceeds the available deposit.");
      }
      await assertOpenPeriod(tx, date);
      const description = `Deposit ${prepaid.reference} applied to invoice #${invoiceId}`;
      const [entry] = await tx.insert(journals).values({
        entryDate: date, description, referenceType: "accounting_credit", referenceId: invoiceId, source: "prepaid", createdBy: actor,
      }).returning();
      await tx.insert(lines).values([
        { journalEntryId: entry.id, accountId: prepaid.liabilityAccountId, counterpartyId: prepaid.counterpartyId, debit: value },
        { journalEntryId: entry.id, accountId: control.accountId, counterpartyId: prepaid.counterpartyId, credit: value },
      ]);
      await tx.insert(credits).values({
        requestKey: randomUUID(), documentId: invoiceId, sourceLineId: control.id, journalEntryId: entry.id,
        purpose: "prepaid_application", amount: value, vat: "0.00", reason: description, createdBy: actor,
      });
      const [movement] = await tx.insert(movements).values({
        requestKey, balanceId: id, movement: "apply", amount: value, journalEntryId: entry.id,
      }).returning();
      await audit(tx, "apply", "accounting_prepaid_movement", movement.id, null, { ...movement, invoiceId }, actor);
      return { status: 201, id: movement.id };
    });
    res.status(result.status).json({ id: result.id });
  } catch (error) { handleError(error, res); }
});

router.post(`${path}/:id/extend`, async (req, res) => {
  const id = Number(req.params.id);
  const { expiryDate, previousExpiryDate } = req.body ?? {};
  const reason = label(req.body?.reason, 180);
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Dubai" }).format(new Date());
  if (!validId(id) || !isCalendarDate(expiryDate) || !isCalendarDate(previousExpiryDate) || expiryDate <= previousExpiryDate ||
      expiryDate < today || !reason) {
    res.status(400).json({ error: "Choose a later expiry date and enter the reason." }); return;
  }
  try {
    const [updated] = await db.transaction(async (tx) => {
      const [balance] = await tx.select({ record: balances, status: journals.status }).from(balances)
        .innerJoin(journals, eq(journals.id, balances.journalEntryId))
        .where(eq(balances.id, id)).for("update", { of: journals });
      if (!balance || balance.status !== "posted" || balance.record.expiryDate !== previousExpiryDate) {
        throw new PaymentError("This balance or expiry date changed. Refresh and review it.");
      }
      const [expiry] = await tx.select({ id: movements.id }).from(movements)
        .innerJoin(journals, eq(journals.id, movements.journalEntryId))
        .where(and(eq(movements.balanceId, id), eq(movements.movement, "expiry"), eq(journals.status, "posted"))).limit(1);
      if (expiry) throw new PaymentError("Reverse the posted expiry before extending this balance.");
      const changes = await tx.update(balances).set({ expiryDate }).where(eq(balances.id, id)).returning();
      await audit(tx, "extend_expiry", "accounting_prepaid_balance", id, { expiryDate: previousExpiryDate }, { expiryDate, reason }, req.session.staffId);
      return changes;
    });
    res.json({ id: updated.id, expiryDate: updated.expiryDate });
  } catch (error) { handleError(error, res); }
});

export default router;
