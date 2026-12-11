import { randomUUID } from "node:crypto";
import { Router, type IRouter, type Response } from "express";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import {
  accountingWalletCheckoutsTable, salesTable, accountingPrepaidBalancesTable as balances, accountingPrepaidMovementsTable as movements,
  accountingCreditsTable as credits, accountingDocumentDraftsTable as documents, counterpartiesTable, accountsTable, clientPackagesTable, clientMembershipsTable, giftCardsTable, appointmentsTable, clientsTable, db, journalEntriesTable as journals, journalLinesTable as lines, prepaidKinds,
} from "@workspace/db";
import { assertOpenPeriod, audit, CLOSED_PERIOD_MESSAGE, ensureDefaultAccounts, isCalendarDate, parseLedgerAmount } from "../services/accounting";
import { requireAccountingAccess } from "../services/accounting-access";
import { canApprovePayment, openPaymentBalances, PaymentError, paymentFundsAccounts } from "../services/accounting-payments";
import { lockPrepaidBalanceForExtension, postPrepaidMovement } from "../services/accounting-prepaid-movements";
import { isMockPaymentMode } from "../services/payments";
import { salonDate, salonPrepaidEnabled } from "../services/salon-prepaid";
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

router.get(`${path}/wallet-checkouts`, async (_req, res) => {
  if (!salonPrepaidEnabled()) { res.json(null); return; }
  const checkouts = await db.select({
    saleId: salesTable.id, journalId: accountingWalletCheckoutsTable.journalId,
    customerName: clientsTable.name, amount: salesTable.total,
    date: journals.entryDate, voidedAt: salesTable.voidedAt,
  }).from(accountingWalletCheckoutsTable)
    .innerJoin(salesTable, eq(salesTable.id, accountingWalletCheckoutsTable.saleId))
    .innerJoin(clientsTable, eq(clientsTable.id, salesTable.clientId))
    .innerJoin(journals, eq(journals.id, accountingWalletCheckoutsTable.journalId))
    .orderBy(desc(salesTable.id)).limit(50);
  res.json(checkouts);
});

const booking = appointmentsTable;
const paidMockBooking = and(eq(booking.bookingSource, "online"), eq(booking.paymentStatus, "paid"),
  eq(booking.paymentProvider, "mock"), sql`starts_with(${booking.paymentReference}, 'mock_cs_' || ${booking.id} || '_')`);
const bookingDepositsEnabled = () => salonPrepaidEnabled() && isMockPaymentMode();

router.get(`${path}/booking-payments`, async (_req, res) => {
  if (!bookingDepositsEnabled()) { res.json(null); return; }
  const rows = await db.select({
    id: booking.id, date: booking.createdAt, reference: booking.paymentReference, amount: booking.totalPrice, customerName: clientsTable.name,
  }).from(booking).innerJoin(clientsTable, eq(clientsTable.id, booking.clientId))
    .leftJoin(balances, and(eq(balances.kind, "deposit"), eq(balances.operationalSaleId, booking.id)))
    .where(and(paidMockBooking, sql`${balances.id} IS NULL`, sql`${booking.totalPrice} > 0`))
    .orderBy(desc(booking.id)).limit(100);
  res.json(rows.map((row) => ({ ...row, date: salonDate(row.date) })));
});

router.post(`${path}/booking-payments/:id/approve`, async (req, res) => {
  if (!bookingDepositsEnabled()) { res.status(404).json({ error: "Booking payment testing is unavailable." }); return; }
  const id = Number(req.params.id);
  if (!validId(id) || req.body?.confirmed !== true) {
    res.status(400).json({ error: "Confirm the received booking payment." }); return;
  }
  const actor = req.session.staffId!;
  try {
    const result = await db.transaction(async (tx) => {
      if (!await canApprovePayment(tx, actor, req.session.role)) {
        throw new PaymentError("Your administrator has not granted payment approval.", 403);
      }
      const [payment] = await tx.select().from(booking).where(and(eq(booking.id, id), paidMockBooking)).for("update");
      if (!payment) throw new PaymentError("No confirmed test payment was found for this booking.", 404);
      const [prior] = await tx.select({ id: balances.id }).from(balances)
        .where(and(eq(balances.kind, "deposit"), eq(balances.operationalSaleId, id)));
      if (prior) return { status: 200, id: prior.id };
      const amount = parseLedgerAmount(payment.totalPrice);
      if (!amount || amount.minorUnits <= 0n) throw new PaymentError("The booking amount must be greater than zero.", 400);
      const date = salonDate(payment.createdAt);
      await assertOpenPeriod(tx, date);
      const [client] = await tx.select().from(clientsTable).where(eq(clientsTable.id, payment.clientId)).for("update");
      if (!client) throw new PaymentError("The booking customer is missing.");
      const customers = await tx.select().from(counterpartiesTable)
        .where(and(eq(counterpartiesTable.type, "customer"), eq(counterpartiesTable.clientId, client.id))).limit(2);
      if (customers.length > 1) throw new PaymentError("More than one accounting customer is linked to this salon client.");
      const [customer] = customers.length ? customers : await tx.insert(counterpartiesTable)
        .values({ type: "customer", name: client.name, clientId: client.id }).returning();
      await ensureDefaultAccounts(tx);
      const activeAccounts = await tx.select().from(accountsTable)
        .where(and(inArray(accountsTable.code, ["1010", liabilityCodes.deposit]), eq(accountsTable.isActive, true)));
      const funds = activeAccounts.find((account) => account.code === "1010" && account.type === "asset");
      const liability = activeAccounts.find((account) => account.code === liabilityCodes.deposit && account.type === "liability");
      if (!funds || !liability) throw new PaymentError("Card Clearing or Customer Advances is unavailable.");
      const [entry] = await tx.insert(journals).values({
        entryDate: date, description: `Test booking deposit #${id} · ${payment.paymentReference}`,
        referenceType: "accounting_prepaid_balance", referenceId: id, source: "prepaid", createdBy: actor,
      }).returning();
      await tx.insert(lines).values([
        { journalEntryId: entry.id, accountId: funds.id, debit: amount.decimal },
        { journalEntryId: entry.id, accountId: liability.id, counterpartyId: customer.id, credit: amount.decimal },
      ]);
      const [created] = await tx.insert(balances).values({
        kind: "deposit", reference: `MOCK-BOOKING-${id}`, operationalSaleId: id,
        counterpartyId: customer.id, customerName: customer.name, originalAmount: amount.decimal,
        liabilityAccountId: liability.id, journalEntryId: entry.id,
      }).returning();
      await audit(tx, "approve", "accounting_prepaid_balance", created.id, null, created, actor);
      return { status: 201, id: created.id };
    });
    res.status(result.status).json({ id: result.id });
  } catch (error) { handleError(error, res); }
});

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
  if (kind === "deposit" && /^MOCK-BOOKING-\d+$/.test(ref)) {
    res.status(400).json({ error: "Approve this payment from the test booking payment list." }); return;
  }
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

  try {
    const result = await postPrepaidMovement({
      mode: "manual", id, date, movement, accountId, requestKey, reason,
      actor: req.session.staffId!, amount: amount.minorUnits,
    });
    if (!result) throw new Error("Manual prepaid movement returned no result.");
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
      const [source] = await tx.select({ kind: balances.kind, operationalSaleId: balances.operationalSaleId })
        .from(balances).where(eq(balances.id, id));
      const operationalId = source?.operationalSaleId;
      const table = source?.kind === "package" ? clientPackagesTable :
        source?.kind === "membership" ? clientMembershipsTable : source?.kind === "gift_card" ? giftCardsTable : undefined;
      if (table && operationalId != null) {
        const [linked] = await tx.select({ expiryDate: table.expiryDate }).from(table).where(eq(table.id, operationalId)).for("update");
        if (!linked) throw new PaymentError("The linked prepaid purchase is missing.");
        if (linked.expiryDate !== previousExpiryDate) throw new PaymentError("The linked purchase expiry changed. Refresh and review it.");
      }
      await lockPrepaidBalanceForExtension(tx, id, previousExpiryDate);
      if (table && operationalId != null) await tx.update(table).set({ expiryDate }).where(eq(table.id, operationalId));
      const changes = await tx.update(balances).set({ expiryDate }).where(eq(balances.id, id)).returning();
      await audit(tx, "extend_expiry", "accounting_prepaid_balance", id, { expiryDate: previousExpiryDate }, { expiryDate, reason }, req.session.staffId);
      return changes;
    });
    res.json({ id: updated.id, expiryDate: updated.expiryDate });
  } catch (error) { handleError(error, res); }
});

export default router;
