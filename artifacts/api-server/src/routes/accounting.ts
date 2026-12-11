import { createHash } from "node:crypto";
import { Router, type IRouter } from "express";
import { and, desc, eq, gte, inArray, lte, sql } from "drizzle-orm";
import { db, salesTable, accountingCardSettlementLinesTable, accountingCreditsTable, accountingPaymentBatchesTable, accountingPaymentsTable, accountingPrepaidBalancesTable, accountingPrepaidMovementsTable, accountingRefundsTable, accountingStaffPayablesTable, accountingStaffPayoutsTable, accountsTable, accountingPeriodsTable, journalEntriesTable, journalLinesTable, taxCodesTable, bankAccountsTable, bankTransactionsTable, paymentAllocationsTable, counterpartiesTable, accountingAuditLogTable, staffTable, wagePaymentsTable } from "@workspace/db";
import { audit, isCalendarDate, assertOpenPeriod, CLOSED_PERIOD_MESSAGE, lockPeriodClosing, parseLedgerAmount, postSaleTx, postExpenseTx, ensureDefaultAccounts } from "../services/accounting";

import { hasAccountingAccess, requireAccountingAccess } from "../services/accounting-access";
import { formatMoney, parseTaxRate } from "../services/document-vat";
import { restoreDirectGiftUse, restoreSalonServiceUse, salonDate } from "../services/salon-prepaid";
import { restoreWalletCheckout } from "../services/wallet-checkout";
import { previewOpeningBalances } from "../services/opening-balances";

import { canApprovePayment, guardPaymentJournalReversal, lockPaymentSource, lockPaymentSources, openPaymentBalances, PaymentError, rejectLegacyControlAllocation } from "../services/accounting-payments";

const router: IRouter = Router();

function openingFingerprint(csv: string, date: string) {
  return createHash("sha256").update(date).update("\0").update(csv).digest("hex");
}

function amount(value: unknown) { const n = Number(value); if (!Number.isFinite(n) || n < 0) throw new Error("INVALID_AMOUNT"); return n.toFixed(2); }
function validateDate(value: unknown) { if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) throw new Error("INVALID_DATE"); return value; }



router.get("/accounting/accounts", async (_req,res) => {
  await db.transaction(tx => ensureDefaultAccounts(tx));
  res.json(await db.select().from(accountsTable).orderBy(accountsTable.code));
});

router.post("/accounting/accounts", async (req,res) => {
  const { code, name, type, parentId } = req.body;
  if (!/^\d{3,8}$/.test(String(code ?? "")) || !name || !["asset","liability","equity","revenue","expense"].includes(type)) { res.status(400).json({error:"Valid code, name and account type are required"}); return; }
  const [row] = await db.insert(accountsTable).values({code:String(code),name:String(name),type,parentId:parentId ? Number(parentId) : null}).returning();
  res.status(201).json(row);
});

router.post("/accounting/opening-balances/preview", async (req, res) => {
  const { csv } = req.body ?? {};
  if (typeof csv !== "string" || Buffer.byteLength(csv, "utf8") > 48_000) {
    res.status(400).json({ error: "Provide a CSV of up to 48 KB." });
    return;
  }

  const accounts = await db.select({
    code: accountsTable.code,
    name: accountsTable.name,
    isActive: accountsTable.isActive,
  }).from(accountsTable);
  try {
    res.json(previewOpeningBalances(csv, accounts));
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    res.status(400).json({ error: error.message });
  }
});

router.post("/accounting/opening-balances/post", requireAccountingAccess("opening_balances"), async (req, res) => {
  const { csv, entryDate, confirmed, requestKey } = req.body ?? {};
  if (typeof csv !== "string" || Buffer.byteLength(csv, "utf8") > 48_000 ||
      !isCalendarDate(entryDate) || confirmed !== true || typeof requestKey !== "string" ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(requestKey)) {
    res.status(400).json({ error: "Provide a reviewed CSV, an opening date and confirmation." });
    return;
  }

  const actor = req.session.staffId!;
  try {
    const result = await db.transaction(async (tx) => {
      await lockPeriodClosing(tx);
      const [prior] = await tx.select().from(journalEntriesTable)
        .where(and(eq(journalEntriesTable.referenceType, "opening_balance"), sql`${journalEntriesTable.reversalOfId} IS NULL`)).limit(1);
      if (prior) {
        const [log] = await tx.select({ afterData: accountingAuditLogTable.afterData }).from(accountingAuditLogTable)
          .where(and(eq(accountingAuditLogTable.entityId, prior.id), eq(accountingAuditLogTable.entityType, "opening_balance"),
            eq(accountingAuditLogTable.action, "post"))).limit(1);
        const replay = log?.afterData ? JSON.parse(log.afterData) as { requestKey?: string; fingerprint?: string } : null;
        if (prior.createdBy === actor && replay?.requestKey === requestKey &&
            replay.fingerprint === openingFingerprint(csv, entryDate)) return { status: 200, body: prior };
        return { status: 409, body: { error: "Opening balances were already posted. Use an adjustment journal for corrections." } };
      }

      await assertOpenPeriod(tx, entryDate);
      const [history] = await tx.select({ id: journalEntriesTable.id }).from(journalEntriesTable)
        .where(and(lte(journalEntriesTable.entryDate, entryDate), inArray(journalEntriesTable.status, ["posted", "reversed"]))).limit(1);
      if (history) return { status: 409, body: { error: "CAS already has postings on or before this date. Reconcile them with the accountant before cutover." } };

      const accounts = await tx.select().from(accountsTable).for("share");
      let preview;
      try {
        preview = previewOpeningBalances(csv, accounts);
      } catch (error) {
        if (!(error instanceof Error)) throw error;
        return { status: 400, body: { error: error.message } };
      }
      if (!preview.balanced || preview.rows.length < 2) {
        return { status: 400, body: { error: "Post a balanced CSV with at least two valid rows." } };
      }
      if (preview.rows.some((row) => (row.code === "1100" && (Number(row.debit) === 0 || !row.detail)) ||
          (row.code === "2000" && (Number(row.credit) === 0 || !row.detail)))) {
        return { status: 400, body: { error: "List each unpaid invoice as a receivable debit and each unpaid bill as a payable credit. Include the party and document reference in the detail column." } };
      }

      const accountIds = new Map(accounts.map(({ code, id }) => [code, id]));
      const [entry] = await tx.insert(journalEntriesTable).values({
        entryDate, description: "Opening balances", source: "opening_balance", referenceType: "opening_balance", createdBy: actor,
      }).returning();
      const lines = preview.rows.map(({ code, debit, credit, name, detail }) => ({
        journalEntryId: entry.id, accountId: accountIds.get(code)!, debit, credit, description: detail || name,
      }));
      await tx.insert(journalLinesTable).values(lines);
      await audit(tx, "post", "opening_balance", entry.id, null, { entry, lines, requestKey, fingerprint: openingFingerprint(csv, entryDate) }, actor);
      return { status: 201, body: entry };
    });
    res.status(result.status).json(result.body);
  } catch (error) {
    if (!(error instanceof Error) || error.message !== "ACCOUNTING_PERIOD_CLOSED") throw error;
    res.status(409).json({ error: CLOSED_PERIOD_MESSAGE });
  }
});

router.get("/accounting/journals", async (req,res) => {
  const { from, to, status } = req.query as Record<string,string>;
  const conditions:any[]=[];
  if(from) conditions.push(gte(journalEntriesTable.entryDate, from));
  if(to) conditions.push(lte(journalEntriesTable.entryDate, to));
  if(status) conditions.push(eq(journalEntriesTable.status,status as any));
  const rows=await db.select().from(journalEntriesTable).where(conditions.length?and(...conditions):undefined).orderBy(desc(journalEntriesTable.entryDate),desc(journalEntriesTable.id));
  const result=await Promise.all(rows.map(async e=>({entry:e,lines:await db.select().from(journalLinesTable).where(eq(journalLinesTable.journalEntryId,e.id))})));
  res.json(result);
});

router.post("/accounting/journals", requireAccountingAccess("post_manual_journals"), async (req,res) => {
  const { entryDate, description, lines, source="manual" }=req.body;
  try{
    const date=validateDate(entryDate);
    if(typeof description !== "string" || !description.trim() || !Array.isArray(lines) || lines.length<2) throw new Error("INVALID_JOURNAL");
    let debits = 0n;
    let credits = 0n;
    const parsed = lines.map((line) => {
      if (!line || typeof line !== "object") throw new Error("INVALID_JOURNAL");
      const accountId = Number(line.accountId);
      const debit = parseLedgerAmount(line.debit);
      const credit = parseLedgerAmount(line.credit);
      if (!debit || !credit || !Number.isSafeInteger(accountId) || accountId <= 0 || (debit.minorUnits === 0n) === (credit.minorUnits === 0n)) {
        throw new Error("INVALID_JOURNAL");
      }
      debits += debit.minorUnits;
      credits += credit.minorUnits;
      return { accountId, description: line.description, debit: debit.decimal, credit: credit.decimal, taxCode: line.taxCode ?? null };
    });
    if (debits !== credits) throw new Error("JOURNAL_NOT_BALANCED");
    const result=await db.transaction(async tx=>{
      await assertOpenPeriod(tx,date);
      const accountIds = [...new Set(parsed.map((line) => line.accountId))];
      const activeAccounts = await tx.select({ id: accountsTable.id }).from(accountsTable)
        .where(and(inArray(accountsTable.id, accountIds), eq(accountsTable.isActive, true)));
      if (activeAccounts.length !== accountIds.length) throw new Error("INVALID_JOURNAL_ACCOUNT");
      const [entry]=await tx.insert(journalEntriesTable).values({entryDate:date,description:description.trim(),source:String(source),createdBy:(req as any).session?.staffId??null}).returning();
      await tx.insert(journalLinesTable).values(parsed.map(l=>({...l,journalEntryId:entry.id})));
      await audit(tx,"create","journal_entry",entry.id,null,{entry,lines:parsed},(req as any).session?.staffId);
      return entry;
    });
    res.status(201).json(result);
  }catch(e){const m=e instanceof Error?e.message:"";const map:any={ACCOUNTING_PERIOD_CLOSED:[409,CLOSED_PERIOD_MESSAGE],JOURNAL_NOT_BALANCED:[400,"Journal entry must balance debits and credits"],INVALID_JOURNAL:[400,"Enter a description and at least two debit or credit lines with up to two decimal places"],INVALID_JOURNAL_ACCOUNT:[400,"Select an active account for each journal line"],INVALID_DATE:[400,"Invalid accounting date"]};if(map[m]){res.status(map[m][0]).json({error:map[m][1]});return;}throw e;}
});

router.post("/accounting/post-sale/:id", async(req,res)=>{
  try{const id=await db.transaction(tx=>postSaleTx(tx,Number(req.params.id),(req as any).session?.staffId));res.status(201).json({journalEntryId:id});}
  catch (error) {
    const message = error instanceof Error ? error.message : "Unable to post sale";
    if (message === "ACCOUNTING_PERIOD_CLOSED") {
      res.status(409).json({ error: CLOSED_PERIOD_MESSAGE });
      return;
    }
    res.status(400).json({ error: message });
  }
});
router.post("/accounting/post-expense/:id", async(req,res)=>{
  try{const id=await db.transaction(tx=>postExpenseTx(tx,Number(req.params.id),(req as any).session?.staffId));res.status(201).json({journalEntryId:id});}
  catch (error) {
    const message = error instanceof Error ? error.message : "Unable to post expense";
    if (message === "ACCOUNTING_PERIOD_CLOSED") {
      res.status(409).json({ error: CLOSED_PERIOD_MESSAGE });
      return;
    }
    res.status(400).json({ error: message });
  }
});

router.post("/accounting/journals/:id/reverse", async(req,res)=>{
  try{
    const id=Number(req.params.id);
    const result=await db.transaction(async tx=>{
      const [original]=await tx.select().from(journalEntriesTable).where(eq(journalEntriesTable.id,id)).for("update");
      if(!original || original.status!=="posted") throw new Error("JOURNAL_NOT_POSTED");
      const actor = req.session.staffId!;
      if (original.referenceType === null && !await hasAccountingAccess(tx, req, "reverse_manual_journals")) {
        throw new PaymentError("You do not have manual journal reversal permission.", 403);
      }
      const [settlement] = await tx.select({ id: accountingCardSettlementLinesTable.journalEntryId })
        .from(accountingCardSettlementLinesTable)
        .innerJoin(journalLinesTable, eq(journalLinesTable.id, accountingCardSettlementLinesTable.receiptLineId))
        .innerJoin(journalEntriesTable, eq(journalEntriesTable.id, accountingCardSettlementLinesTable.journalEntryId))
        .where(and(eq(journalLinesTable.journalEntryId, id), eq(journalEntriesTable.status, "posted"))).limit(1);
      if (settlement) throw new PaymentError("Reverse the card payout before reversing this receipt.");
      if (original.referenceType === "accounting_card_settlement" && !await hasAccountingAccess(tx, req, "settle_card_payouts")) {
        throw new PaymentError("You do not have card payout permission.", 403);
      }
      let staffPayout: typeof accountingStaffPayoutsTable.$inferSelect | undefined;
      if (original.referenceType === "accounting_staff_payable" || original.referenceType === "accounting_staff_payout") {
        if (!await hasAccountingAccess(tx, req, "manage_staff_payables")) throw new PaymentError("You do not have staff payout permission.", 403);
        if (original.referenceType === "accounting_staff_payable") {
          const [payable] = await tx.select({ staffId: accountingStaffPayablesTable.staffId }).from(accountingStaffPayablesTable)
            .where(eq(accountingStaffPayablesTable.journalEntryId, id));
          if (!payable) throw new PaymentError("Only the original staff payable can be reversed.");
          await tx.select({ id: staffTable.id }).from(staffTable).where(eq(staffTable.id, payable.staffId)).for("update");
          const [current] = await tx.select().from(accountingStaffPayablesTable).where(eq(accountingStaffPayablesTable.journalEntryId, id));
          if (current.payoutJournalId !== null) throw new PaymentError("Reverse the payout before reversing its payable.");
        } else {
          const [payout] = await tx.select().from(accountingStaffPayoutsTable).where(eq(accountingStaffPayoutsTable.journalEntryId, id));
          if (!payout) throw new PaymentError("Only the original staff payout can be reversed.");
          await tx.select({ id: staffTable.id }).from(staffTable).where(eq(staffTable.id, payout.staffId)).for("update");
          staffPayout = payout;
        }
      }
      const salonServiceUse = original.referenceType === "salon_package_use" || original.referenceType === "salon_membership_use";
      const directGiftUse = original.referenceType === "salon_gift_card_use";
      const [sale] = original.referenceType === "sale" ? await tx.select({ id: salesTable.id, method: salesTable.paymentMethod })
        .from(salesTable).where(eq(salesTable.id, original.referenceId ?? 0)) : [];
      const walletCheckout = sale?.method === "wallet";
      if (walletCheckout && original.reversalOfId !== null) throw new PaymentError("Only the original wallet sale can be reversed.");
      if ((salonServiceUse || directGiftUse || walletCheckout) && !await hasAccountingAccess(tx, req, "manage_prepaid_balances")) {
        throw new PaymentError("You do not have prepaid ledger permission.", 403);
      }
      const [managedUse] = original.referenceType === "sale" ? await tx.select({ id: accountingPrepaidMovementsTable.id })
        .from(accountingPrepaidMovementsTable).where(eq(accountingPrepaidMovementsTable.journalEntryId, id)).limit(1) : [];
      if (original.referenceType === "salon_prepaid_use" || (managedUse && !walletCheckout)) {
        throw new PaymentError("A salon service use cannot be reversed from the journal alone.");
      }
      if (original.referenceType === "salon_prepaid_receipt" || original.referenceType === "accounting_prepaid_balance" || original.referenceType === "accounting_prepaid_movement") {
        const [gift] = await tx.select({ id: accountingPrepaidBalancesTable.id }).from(accountingPrepaidBalancesTable)
          .where(and(eq(accountingPrepaidBalancesTable.kind, "gift_card"),
            sql`${accountingPrepaidBalancesTable.operationalSaleId} IS NOT NULL`,
            original.referenceType === "salon_prepaid_receipt"
              ? eq(accountingPrepaidBalancesTable.journalEntryId, id)
              : eq(accountingPrepaidBalancesTable.id, original.referenceId ?? 0),
          ));
        if (gift) throw new PaymentError("The gift-card wallet and ledger must be corrected together.");
        if (!await hasAccountingAccess(tx, req, "manage_prepaid_balances")) throw new PaymentError("You do not have prepaid ledger permission.", 403);
        if (original.referenceType !== "accounting_prepaid_movement") {
          const [balance] = await tx.select({ id: accountingPrepaidBalancesTable.id }).from(accountingPrepaidBalancesTable)
            .where(eq(accountingPrepaidBalancesTable.journalEntryId, id));
          if (!balance) throw new PaymentError("Only the original prepaid journal can be reversed.");
          const [movement] = await tx.select({ id: accountingPrepaidMovementsTable.id }).from(accountingPrepaidMovementsTable)
            .innerJoin(journalEntriesTable, eq(journalEntriesTable.id, accountingPrepaidMovementsTable.journalEntryId))
            .where(and(eq(accountingPrepaidMovementsTable.balanceId, balance.id), eq(journalEntriesTable.status, "posted"))).limit(1);
          if (movement) throw new PaymentError("Reverse the related prepaid changes before reversing the receipt.");
        } else {
          const [balance] = await tx.select({ journalId: accountingPrepaidBalancesTable.journalEntryId }).from(accountingPrepaidBalancesTable)
            .innerJoin(accountingPrepaidMovementsTable, eq(accountingPrepaidMovementsTable.balanceId, accountingPrepaidBalancesTable.id))
            .where(eq(accountingPrepaidMovementsTable.journalEntryId, id));
          if (!balance) throw new PaymentError("Only the original prepaid change can be reversed.");
          await tx.select({ id: journalEntriesTable.id }).from(journalEntriesTable)
            .where(eq(journalEntriesTable.id, balance.journalId)).for("update");
        }
      }
      let linkedBatchId: number | undefined;
      let linkedPayment: typeof accountingPaymentsTable.$inferSelect | undefined;
      if (original.referenceType === "accounting_payment") {
        const [payment] = await tx.select().from(accountingPaymentsTable)
          .where(eq(accountingPaymentsTable.postingId, id));
        if (!payment || payment.status !== "approved") throw new PaymentError("Only the original approved payment journal can be reversed.");
        if (!await canApprovePayment(tx, actor, req.session.role)) throw new PaymentError("You do not have payment approval permission.", 403);
        await lockPaymentSource(tx, payment.sourceLineId);
        const [refund] = await tx.select({ id: accountingRefundsTable.id }).from(accountingRefundsTable)
          .innerJoin(journalEntriesTable, eq(journalEntriesTable.id, accountingRefundsTable.journalEntryId))
          .where(and(eq(accountingRefundsTable.paymentId, payment.id), eq(journalEntriesTable.status, "posted"))).limit(1);
        if (refund) throw new PaymentError("Reverse the recorded refunds before reversing this payment.");
        linkedPayment = payment;
      } else if (original.referenceType === "accounting_payment_batch") {
        if (!await canApprovePayment(tx, actor, req.session.role)) throw new PaymentError("You do not have payment approval permission.", 403);
        const [batch] = await tx.select({ id: accountingPaymentBatchesTable.id }).from(accountingPaymentBatchesTable)
          .where(eq(accountingPaymentBatchesTable.postingId, id));
        if (!batch) throw new PaymentError("Only the original split payment journal can be reversed.");
        const allocations = await tx.select().from(accountingPaymentsTable).where(eq(accountingPaymentsTable.batchId, batch.id));
        if (!allocations.length || allocations.some((item) => item.status !== "approved")) {
          throw new PaymentError("Only approved split payments can be reversed.");
        }
        await lockPaymentSources(tx, allocations.map((item) => item.sourceLineId));
        const [refund] = await tx.select({ id: accountingRefundsTable.id }).from(accountingRefundsTable)
          .innerJoin(journalEntriesTable, eq(journalEntriesTable.id, accountingRefundsTable.journalEntryId))
          .where(and(inArray(accountingRefundsTable.paymentId, allocations.map((item) => item.id)), eq(journalEntriesTable.status, "posted"))).limit(1);
        if (refund) throw new PaymentError("Reverse the recorded refunds before reversing this payment.");
        linkedBatchId = batch.id;
      } else if (original.referenceType === "accounting_refund") {
        if (!await canApprovePayment(tx, actor, req.session.role)) throw new PaymentError("You do not have refund reversal permission.", 403);
        const [record] = await tx.select({ refund: accountingRefundsTable, sourceLineId: accountingPaymentsTable.sourceLineId })
          .from(accountingRefundsTable).innerJoin(accountingPaymentsTable, eq(accountingPaymentsTable.id, accountingRefundsTable.paymentId))
          .where(eq(accountingRefundsTable.journalEntryId, id));
        if (!record) throw new PaymentError("Only the original refund journal can be reversed.");
        await lockPaymentSource(tx, record.sourceLineId);
        const [balance] = await openPaymentBalances(tx, record.sourceLineId);
        const available = parseLedgerAmount(balance?.available);
        if (!balance || !available || available.minorUnits < parseLedgerAmount(record.refund.amount)!.minorUnits) {
          throw new PaymentError("Resolve the newer payments or credits on this balance before reversing the refund.");
        }
      } else if (original.referenceType === "accounting_credit") {
        const [credit] = await tx.select().from(accountingCreditsTable).where(eq(accountingCreditsTable.journalEntryId, id));
        if (!credit) throw new PaymentError("Only the original credit journal can be reversed.");
        if (credit.purpose === "prepaid_application") {
          if (!await hasAccountingAccess(tx, req, "manage_prepaid_balances")) throw new PaymentError("You do not have prepaid ledger permission.", 403);
          const [source] = await tx.select({ prepaidJournalId: accountingPrepaidBalancesTable.journalEntryId, invoiceJournalId: journalLinesTable.journalEntryId })
            .from(accountingPrepaidMovementsTable)
            .innerJoin(accountingPrepaidBalancesTable, eq(accountingPrepaidBalancesTable.id, accountingPrepaidMovementsTable.balanceId))
            .innerJoin(journalLinesTable, eq(journalLinesTable.id, credit.sourceLineId))
            .where(eq(accountingPrepaidMovementsTable.journalEntryId, id));
          if (!source) throw new PaymentError("The linked deposit is missing.");
          await tx.select({ id: journalEntriesTable.id }).from(journalEntriesTable)
            .where(inArray(journalEntriesTable.id, [source.prepaidJournalId, source.invoiceJournalId])).orderBy(journalEntriesTable.id).for("update");
        } else {
          if (!await hasAccountingAccess(tx, req, "reverse_documents")) throw new PaymentError("You do not have credit reversal permission.", 403);
          await lockPaymentSource(tx, credit.sourceLineId);
        }
        const [latest] = await tx.select({ id: accountingCreditsTable.id }).from(accountingCreditsTable)
          .innerJoin(journalEntriesTable, eq(journalEntriesTable.id, accountingCreditsTable.journalEntryId))
          .where(and(eq(accountingCreditsTable.sourceLineId, credit.sourceLineId), eq(journalEntriesTable.status, "posted")))
          .orderBy(desc(accountingCreditsTable.id)).limit(1);
        if (latest?.id !== credit.id) throw new PaymentError("Reverse the more recent credits before reversing this one.");
      } else {
        if (original.referenceType === "accounting_document" && !await hasAccountingAccess(tx, req, "reverse_documents")) {
          throw new PaymentError("You do not have document reversal permission.", 403);
        }
        if (original.referenceType === "opening_balance" && req.session.role !== "admin") {
          throw new PaymentError("An administrator must reverse an opening balance journal.", 403);
        }
        await guardPaymentJournalReversal(tx, id);
      }
      const matched = await tx.execute(sql`
        SELECT bank.id FROM bank_transactions bank JOIN journal_lines line ON line.id = bank.matched_journal_line_id
        WHERE line.journal_entry_id = ${id} AND bank.reconciliation_status = 'reconciled' LIMIT 1
      `);
      if (matched.rows.length) throw new PaymentError("Remove the bank match before reversing this journal.");
      const now = new Date();
      const entryDate = salonServiceUse || directGiftUse || walletCheckout || ["accounting_credit", "accounting_refund", "accounting_card_settlement", "accounting_staff_payable", "accounting_staff_payout", "accounting_prepaid_balance", "accounting_prepaid_movement"].includes(original.referenceType ?? "")
        ? salonDate(now)
        : now.toISOString().slice(0, 10);
      if (salonServiceUse) await restoreSalonServiceUse(tx, original, actor);
      if (directGiftUse) await restoreDirectGiftUse(tx, original, actor);
      if (walletCheckout) await restoreWalletCheckout(tx, sale.id, id, actor, entryDate, now);
      await assertOpenPeriod(tx, entryDate);
      const lines=await tx.select().from(journalLinesTable).where(eq(journalLinesTable.journalEntryId,id));
      const [reversal]=await tx.insert(journalEntriesTable).values({
        entryDate,description:`Reversal of #${id}`,
        referenceType:original.referenceType,referenceId:original.referenceId,status:"posted",reversalOfId:id,source:"reversal",createdBy:(req as any).session?.staffId??null,
      }).returning();
      await tx.insert(journalLinesTable).values(lines.map(l=>({journalEntryId:reversal.id,accountId:l.accountId,counterpartyId:l.counterpartyId,description:`Reversal of #${id}`,debit:l.credit,credit:l.debit,taxCode:l.taxCode})));
      await tx.update(journalEntriesTable).set({status:"reversed"}).where(eq(journalEntriesTable.id,id));
      if (linkedPayment) {
        const [updated] = await tx.update(accountingPaymentsTable).set({ status: "reversed" })
          .where(eq(accountingPaymentsTable.id, linkedPayment.id)).returning();
        await audit(tx, "reverse", "accounting_payment", linkedPayment.id, linkedPayment, updated, actor);
      }
      if (linkedBatchId !== undefined) {
        await tx.update(accountingPaymentsTable).set({ status: "reversed" }).where(eq(accountingPaymentsTable.batchId, linkedBatchId));
        await audit(tx, "reverse", "accounting_payment_batch", linkedBatchId, { status: "approved" }, { status: "reversed" }, actor);
      }
      if (staffPayout) {
        await tx.update(accountingStaffPayablesTable).set({ payoutJournalId: null }).where(eq(accountingStaffPayablesTable.payoutJournalId, id));
        if (staffPayout.wagePaymentId !== null) {
          const [wage] = await tx.select().from(wagePaymentsTable).where(eq(wagePaymentsTable.id, staffPayout.wagePaymentId));
          await tx.insert(wagePaymentsTable).values({
            staffId: wage.staffId, periodFrom: wage.periodFrom, periodTo: wage.periodTo, paymentDate: entryDate,
            paymentMethod: wage.paymentMethod, amount: formatMoney(-parseLedgerAmount(wage.amount)!.minorUnits),
            notes: `Reversal of accounting payout journal #${id}`,
          });
        }
        await audit(tx, "reverse", "accounting_staff_payout", staffPayout.id, staffPayout, { reversalId: reversal.id }, actor);
      }
      await audit(tx,"reverse","journal_entry",id,original,reversal,(req as any).session?.staffId);
      return reversal;
    });
    res.status(201).json(result);
  }catch(e){res.status(e instanceof PaymentError ? e.status : 409).json({error:e instanceof Error && e.message === "ACCOUNTING_PERIOD_CLOSED" ? CLOSED_PERIOD_MESSAGE : e instanceof Error ? e.message : "Unable to reverse journal"});}
});

router.get("/accounting/trial-balance", async(req,res)=>{
  const {from,to}=req.query as Record<string,string>;
  const rows=await db.execute(sql`
    SELECT a.id, a.code, a.name, a.type, COALESCE(totals.debit, 0) debit, COALESCE(totals.credit, 0) credit
    FROM accounts a
    LEFT JOIN (
      SELECT jl.account_id, SUM(jl.debit) debit, SUM(jl.credit) credit
      FROM journal_lines jl JOIN journal_entries je ON je.id = jl.journal_entry_id
      WHERE je.status IN ('posted', 'reversed')
        AND je.entry_date >= COALESCE(${from??null}::date, '1900-01-01')
        AND je.entry_date <= COALESCE(${to??null}::date, '2999-12-31')
      GROUP BY jl.account_id
    ) totals ON totals.account_id = a.id
    ORDER BY a.code
  `);
  const accounts=(rows.rows as any[]).map(r=>({...r,debit:Number(r.debit),credit:Number(r.credit),balance:Number(r.debit)-Number(r.credit)}));
  res.json({accounts,totalDebit:accounts.reduce((s,r)=>s+r.debit,0),totalCredit:accounts.reduce((s,r)=>s+r.credit,0)});
});

router.get("/accounting/profit-loss", async(req,res)=>{
  const {from,to}=req.query as Record<string,string>;
  const rows=await db.execute(sql`
    SELECT a.code,a.name,a.type,COALESCE(SUM(jl.credit-jl.debit),0) amount
    FROM accounts a JOIN journal_lines jl ON jl.account_id=a.id JOIN journal_entries je ON je.id=jl.journal_entry_id
    WHERE je.status IN ('posted', 'reversed') AND a.type IN ('revenue','expense')
      AND je.entry_date >= COALESCE(${from??null}::date,'1900-01-01') AND je.entry_date <= COALESCE(${to??null}::date,'2999-12-31')
    GROUP BY a.id ORDER BY a.code
  `);
  const revenue=(rows.rows as any[]).filter(r=>r.type==="revenue").map(r=>({...r,amount:Number(r.amount)}));
  const expenses=(rows.rows as any[]).filter(r=>r.type==="expense").map(r=>({...r,amount:-Number(r.amount)}));
  const totalRevenue = revenue.reduce((sum, row) => sum + row.amount, 0);
  const totalExpenses = expenses.reduce((sum, row) => sum + row.amount, 0);
  res.json({ revenue, expenses, totalRevenue, totalExpenses, netProfit: totalRevenue - totalExpenses });
});

router.get("/accounting/balance-sheet", async(req,res)=>{
  const {to}=req.query as Record<string,string>;
  const rows=await db.execute(sql`
    SELECT a.code,a.name,a.type,COALESCE(SUM(jl.debit-jl.credit),0) balance
    FROM accounts a JOIN journal_lines jl ON jl.account_id=a.id JOIN journal_entries je ON je.id=jl.journal_entry_id
    WHERE je.status IN ('posted', 'reversed') AND a.type IN ('asset','liability','equity')
      AND je.entry_date <= COALESCE(${to??null}::date,'2999-12-31')
    GROUP BY a.id ORDER BY a.code
  `);
  res.json((rows.rows as any[]).map(r=>({...r,balance:Number(r.balance)})));
});

router.get("/accounting/tax-codes", async(_req,res)=>{
  await db.transaction(tx=>ensureDefaultAccounts(tx));
  res.json(await db.select().from(taxCodesTable).orderBy(taxCodesTable.code));
});

router.post("/accounting/tax-codes", requireAccountingAccess("manage_vat"), async (req, res) => {
  const { code, name, rate, outputAccountId, inputAccountId } = req.body ?? {};
  if (typeof code !== "string" || !/^[A-Z0-9_]{1,20}$/.test(code) || typeof name !== "string" ||
      !name.trim() || name.length > 80 || typeof rate !== "string" || parseTaxRate(rate) === null ||
      !Number.isInteger(outputAccountId) || !Number.isInteger(inputAccountId) ||
      outputAccountId <= 0 || inputAccountId <= 0 || outputAccountId > 2147483647 || inputAccountId > 2147483647) {
    res.status(400).json({ error: "Enter a unique VAT code, name, rate from 0 to 100, and both VAT accounts." });
    return;
  }
  const result = await db.transaction(async (tx) => {
    const accounts = await tx.select().from(accountsTable).where(inArray(accountsTable.id, [outputAccountId, inputAccountId])).for("share");
    if (!accounts.some((account) => account.id === outputAccountId && account.type === "liability" && account.isActive && account.code !== "2000") ||
        !accounts.some((account) => account.id === inputAccountId && account.type === "asset" && account.isActive && account.code !== "1100")) {
      return { status: 400, body: { error: "Select an active input VAT asset and output VAT liability account." } };
    }
    const [row] = await tx.insert(taxCodesTable).values({ code, name: name.trim(), rate, outputAccountId, inputAccountId })
      .onConflictDoNothing({ target: taxCodesTable.code }).returning();
    if (!row) return { status: 409, body: { error: "This VAT code already exists." } };
    await audit(tx, "create", "tax_code", row.id, null, row, req.session.staffId);
    return { status: 201, body: row };
  });
  res.status(result.status).json(result.body);
});

router.post("/accounting/periods", async (req, res) => {
  const { name, startDate, endDate } = req.body;
  if (typeof name !== "string" || !name.trim() ||
      !isCalendarDate(startDate) || !isCalendarDate(endDate) || startDate > endDate) {
    res.status(400).json({ error: "Enter a name and a valid start and end date." });
    return;
  }
  const [row] = await db.insert(accountingPeriodsTable)
    .values({ name: name.trim(), startDate, endDate })
    .onConflictDoNothing({ target: accountingPeriodsTable.name })
    .returning();
  if (!row) {
    res.status(409).json({ error: "A period with that name already exists." });
    return;
  }
  res.status(201).json(row);
});

router.get("/accounting/periods", async (_req, res) => {
  res.json(await db.select().from(accountingPeriodsTable).orderBy(desc(accountingPeriodsTable.startDate)));
});

router.post("/accounting/periods/:id/close", requireAccountingAccess("close_periods"), async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id < 1 || id > 2147483647) {
    res.status(400).json({ error: "Invalid accounting period." });
    return;
  }

  const result = await db.transaction(async (tx) => {
    await lockPeriodClosing(tx);
    const [period] = await tx.select().from(accountingPeriodsTable).where(eq(accountingPeriodsTable.id, id));
    if (!period) return { status: 404, body: { error: "Accounting period not found." } };
    if (period.status === "closed") return { status: 409, body: { error: "Accounting period is already closed." } };

    const invalid = await tx.execute(sql`
      SELECT entry.id
      FROM journal_entries entry
      LEFT JOIN journal_lines line ON line.journal_entry_id = entry.id
      WHERE entry.entry_date BETWEEN ${period.startDate} AND ${period.endDate}
        AND entry.status IN ('posted', 'reversed')
      GROUP BY entry.id
      HAVING COUNT(line.id) < 2 OR SUM(line.debit) <> SUM(line.credit)
      ORDER BY entry.id
      LIMIT 1
    `);
    if (invalid.rows.length) {
      return { status: 409, body: { error: `Journal #${invalid.rows[0].id} must balance and have at least two lines before closing.` } };
    }

    const actorId = req.session?.staffId;
    const [closed] = await tx.update(accountingPeriodsTable)
      .set({ status: "closed", closedAt: new Date(), closedBy: actorId ?? null })
      .where(eq(accountingPeriodsTable.id, id)).returning();
    await audit(tx, "close", "accounting_period", id, period, closed, actorId);
    return { status: 200, body: closed };
  });

  res.status(result.status).json(result.body);
});

router.post("/accounting/periods/:id/reopen", requireAccountingAccess("reopen_periods"), async (req, res) => {
  const id = bankId(req.params.id);
  const reason = typeof req.body?.reason === "string" ? req.body.reason.trim() : "";
  if (!id || !reason || reason.length > 240) {
    res.status(400).json({ error: "Enter a reason of up to 240 characters." });
    return;
  }
  const result = await db.transaction(async (tx) => {
    await lockPeriodClosing(tx);
    const [prior] = await tx.select().from(accountingPeriodsTable).where(eq(accountingPeriodsTable.id, id));
    if (!prior) return { status: 404, body: { error: "Accounting period not found." } };
    if (prior.status !== "closed") return { status: 409, body: { error: "This accounting period is already open." } };
    const [reopened] = await tx.update(accountingPeriodsTable)
      .set({ status: "open", closedAt: null, closedBy: null })
      .where(eq(accountingPeriodsTable.id, id)).returning();
    await audit(tx, "reopen", "accounting_period", id, prior, { ...reopened, reason }, req.session.staffId);
    return { status: 200, body: reopened };
  });
  res.status(result.status).json(result.body);
});

function bankId(value: unknown) {
  if (typeof value !== "number" && typeof value !== "string") return null;
  const id = Number(value);
  return Number.isInteger(id) && id > 0 && id <= 2147483647 ? id : null;
}

router.post("/accounting/bank-accounts", requireAccountingAccess("manage_bank_accounts"), async (req, res) => {
  const { name, accountId: rawId, currency = "AED" } = req.body ?? {};
  const accountId = bankId(rawId);
  if (!accountId || typeof name !== "string" || !name.trim() || name.trim().length > 100 || currency !== "AED") {
    res.status(400).json({ error: "Enter a bank account name and choose an AED ledger account." });
    return;
  }
  const result = await db.transaction(async (tx) => {
    const [account] = await tx.select().from(accountsTable).where(eq(accountsTable.id, accountId)).for("update");
    if (!account?.isActive || account.type !== "asset" || ["1000", "1010", "1100", "1200", "2110"].includes(account.code)) {
      return { code: 400, body: { error: "Choose an active bank ledger account." } };
    }
    const [existing] = await tx.select().from(bankAccountsTable).where(and(
      eq(bankAccountsTable.accountId, accountId), eq(bankAccountsTable.isActive, true),
    ));
    if (existing) return { code: 409, body: { error: "This ledger account is already mapped to a bank." } };
    const [bank] = await tx.insert(bankAccountsTable).values({ name: name.trim(), accountId, currency }).returning();
    return { code: 201, body: bank };
  });
  res.status(result.code).json(result.body);
});

router.get("/accounting/bank-accounts", async (_req, res) => {
  res.json(await db.select().from(bankAccountsTable).orderBy(bankAccountsTable.name));
});

router.post("/accounting/bank-transactions", requireAccountingAccess("record_bank_transactions"), async (req, res) => {
  const { bankAccountId: rawId, transactionDate, description, amount: rawAmount, direction = "deposit", reference } = req.body ?? {};
  const bankAccountId = bankId(rawId);
  const deposit = parseLedgerAmount(rawAmount);
  if (!bankAccountId || !isCalendarDate(transactionDate) || !deposit || deposit.minorUnits <= 0n ||
      (direction !== "deposit" && direction !== "withdrawal") ||
      typeof description !== "string" || !description.trim() || description.trim().length > 200 ||
      (reference != null && (typeof reference !== "string" || reference.trim().length > 200))) {
    res.status(400).json({ error: "Enter a bank account, date, description, and positive AED amount with up to two decimals." });
    return;
  }
  const [account] = await db.select().from(bankAccountsTable)
    .where(and(eq(bankAccountsTable.id, bankAccountId), eq(bankAccountsTable.isActive, true), eq(bankAccountsTable.currency, "AED")));
  if (!account) { res.status(404).json({ error: "Active AED bank account not found." }); return; }
  const [row] = await db.insert(bankTransactionsTable).values({
    bankAccountId, transactionDate, description: description.trim(),
    amount: direction === "withdrawal" ? `-${deposit.decimal}` : deposit.decimal, reference: reference?.trim() || null,
  }).returning();
  res.status(201).json(row);
});

router.get("/accounting/bank-transactions", async (req, res) => {
  const { bankAccountId, status } = req.query;
  const id = bankAccountId === undefined ? null : bankId(bankAccountId);
  if ((bankAccountId !== undefined && !id) ||
      (status !== undefined && status !== "unreconciled" && status !== "reconciled")) {
    res.status(400).json({ error: "Choose a valid bank account and match status." }); return;
  }
  res.json(await db.select().from(bankTransactionsTable).where(and(
    id === null ? undefined : eq(bankTransactionsTable.bankAccountId, id),
    status === undefined ? undefined : eq(bankTransactionsTable.reconciliationStatus, status),
  )).orderBy(desc(bankTransactionsTable.transactionDate), desc(bankTransactionsTable.id)));
});

router.get("/accounting/bank-transactions/:id/matches", async (req, res) => {
  const id = bankId(req.params.id);
  if (!id) { res.status(400).json({ error: "Invalid bank transaction." }); return; }
  const result = await db.execute(sql`
    SELECT line.id, entry.id AS "journalId", entry.entry_date AS "entryDate", entry.description, ABS(deposit.amount) AS amount
    FROM bank_transactions deposit
    JOIN accounting_bank_accounts bank ON bank.id = deposit.bank_account_id
    JOIN accounts account ON account.id = bank.account_id
    JOIN journal_lines line ON line.account_id = bank.account_id
    JOIN journal_entries entry ON entry.id = line.journal_entry_id
    WHERE deposit.id = ${id} AND deposit.reconciliation_status = 'unreconciled'
      AND bank.is_active AND bank.currency = 'AED' AND account.is_active AND account.type = 'asset'
      AND account.code NOT IN ('1000', '1010', '1100', '1200', '2110')
      AND NOT EXISTS (
        SELECT 1 FROM accounting_bank_accounts other
        WHERE other.account_id = bank.account_id AND other.id <> bank.id AND other.is_active
      )
      AND entry.status = 'posted' AND entry.reversal_of_id IS NULL
      AND entry.entry_date <= deposit.transaction_date
      AND ((deposit.amount > 0 AND line.debit = deposit.amount AND line.credit = 0)
        OR (deposit.amount < 0 AND line.credit = -deposit.amount AND line.debit = 0))
      AND NOT EXISTS (
        SELECT 1 FROM bank_transactions used_deposit
        WHERE used_deposit.matched_journal_line_id = line.id AND used_deposit.reconciliation_status = 'reconciled'
      )
    ORDER BY entry.entry_date DESC, line.id DESC
  `);
  res.json(result.rows);
});

router.post("/accounting/bank-transactions/:id/reconcile", requireAccountingAccess("manage_bank_matches"), async (req, res) => {
  const id = bankId(req.params.id);
  const lineId = bankId(req.body?.journalLineId);
  if (!id || !lineId) { res.status(400).json({ error: "Choose a bank transaction and a journal line." }); return; }
  const result = await db.transaction(async (tx) => {
    const [deposit] = await tx.select().from(bankTransactionsTable).where(eq(bankTransactionsTable.id, id)).for("update");
    if (!deposit) return { code: 404, body: { error: "Bank transaction not found." } };
    if (deposit.reconciliationStatus === "reconciled") {
      return deposit.matchedJournalLineId === lineId
        ? { code: 200, body: deposit }
        : { code: 409, body: { error: "Remove the existing match before selecting another journal line." } };
    }
    const eligible = await tx.execute(sql`
      SELECT entry.id FROM journal_lines line
      JOIN journal_entries entry ON entry.id = line.journal_entry_id
      JOIN accounting_bank_accounts bank ON bank.account_id = line.account_id
      JOIN accounts account ON account.id = bank.account_id
      WHERE line.id = ${lineId} AND bank.id = ${deposit.bankAccountId}
        AND bank.is_active AND bank.currency = 'AED' AND account.is_active AND account.type = 'asset'
        AND account.code NOT IN ('1000', '1010', '1100', '1200', '2110')
      AND NOT EXISTS (
        SELECT 1 FROM accounting_bank_accounts other
        WHERE other.account_id = bank.account_id AND other.id <> bank.id AND other.is_active
      )
        AND entry.status = 'posted' AND entry.reversal_of_id IS NULL AND entry.entry_date <= ${deposit.transactionDate}
        AND ((${deposit.amount}::numeric > 0 AND line.debit = ${deposit.amount}::numeric AND line.credit = 0)
          OR (${deposit.amount}::numeric < 0 AND line.credit = -(${deposit.amount}::numeric) AND line.debit = 0))
      FOR UPDATE OF entry
    `);
    if (!eligible.rows.length) return { code: 409, body: { error: "The journal line must be posted to the same bank account and match the bank transaction amount and direction." } };
    const [used] = await tx.select({ id: bankTransactionsTable.id }).from(bankTransactionsTable)
      .where(and(eq(bankTransactionsTable.matchedJournalLineId, lineId), eq(bankTransactionsTable.reconciliationStatus, "reconciled"))).limit(1);
    if (used) return { code: 409, body: { error: "That journal line is already matched to another bank transaction." } };
    const [matched] = await tx.update(bankTransactionsTable).set({ matchedJournalLineId: lineId, reconciliationStatus: "reconciled" })
      .where(eq(bankTransactionsTable.id, id)).returning();
    await audit(tx, "reconcile", "bank_transaction", id, deposit, matched, req.session.staffId);
    return { code: 200, body: matched };
  });
  res.status(result.code).json(result.body);
});

router.post("/accounting/bank-transactions/:id/unmatch", requireAccountingAccess("manage_bank_matches"), async (req, res) => {
  const id = bankId(req.params.id);
  if (!id) { res.status(400).json({ error: "Invalid bank transaction." }); return; }
  const row = await db.transaction(async (tx) => {
    const [prior] = await tx.select().from(bankTransactionsTable).where(eq(bankTransactionsTable.id, id)).for("update");
    if (!prior || prior.reconciliationStatus === "unreconciled") return prior;
    const [updated] = await tx.update(bankTransactionsTable)
      .set({ matchedJournalLineId: null, reconciliationStatus: "unreconciled" })
      .where(eq(bankTransactionsTable.id, id)).returning();
    await audit(tx, "unmatch", "bank_transaction", id, prior, updated, req.session.staffId);
    return updated;
  });
  if (!row) { res.status(404).json({ error: "Bank transaction not found." }); return; }
  res.json(row);
});

router.post("/accounting/counterparties",async(req,res)=>{
  const {type,name,clientId}=req.body;if(!["customer","vendor","other"].includes(type)||!name){res.status(400).json({error:"type and name required"});return;}
  const [row]=await db.insert(counterpartiesTable).values({type,name,clientId:clientId?Number(clientId):null}).returning();res.status(201).json(row);
});
router.post("/accounting/payment-allocations",async(req,res)=>{
  const {counterpartyId,journalLineId,allocatedAmount}=req.body;
  try {
    await rejectLegacyControlAllocation(db, Number(journalLineId));
    const [row] = await db.insert(paymentAllocationsTable).values({
      counterpartyId: Number(counterpartyId), journalLineId: Number(journalLineId), allocatedAmount: amount(allocatedAmount),
    }).returning();
    res.status(201).json(row);
  } catch (error) {
    if (!(error instanceof PaymentError)) throw error;
    res.status(error.status).json({ error: error.message });
  }
});

export default router;
