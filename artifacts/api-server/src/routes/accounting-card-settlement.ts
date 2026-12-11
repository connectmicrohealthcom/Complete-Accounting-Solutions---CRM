import { Router, type IRouter } from "express";
import { and, eq, sql } from "drizzle-orm";
import {
  accountingCardSettlementLinesTable as settlements, accountsTable, bankAccountsTable,
  bankTransactionsTable as deposits, db, journalEntriesTable as journals, journalLinesTable as lines,
} from "@workspace/db";
import { assertOpenPeriod, audit, CLOSED_PERIOD_MESSAGE, parseLedgerAmount } from "../services/accounting";
import { requireAccountingAccess } from "../services/accounting-access";
import { lockPaymentSources, PaymentError } from "../services/accounting-payments";
import { formatMoney, moneyLimit } from "../services/document-vat";

const router: IRouter = Router();
const path = "/accounting/bank-transactions/:id/card-settlement";

function validId(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value > 0 && value <= 2147483647;
}

function eligibleReceipts(date: string) {
  return sql`
    FROM journal_lines receipt JOIN journal_entries original ON original.id = receipt.journal_entry_id
    JOIN accounts clearing ON clearing.id = receipt.account_id
    WHERE clearing.code = '1010' AND clearing.is_active AND receipt.debit > 0 AND receipt.credit = 0
      AND original.entry_date <= ${date} AND original.status = 'posted' AND original.reversal_of_id IS NULL
      AND original.reference_type IN ('sale', 'accounting_payment', 'accounting_payment_batch', 'salon_prepaid_receipt')
      AND NOT EXISTS (
        SELECT 1 FROM cas_private.accounting_card_settlement_lines match
        JOIN journal_entries settlement ON settlement.id = match.journal_entry_id
        WHERE match.receipt_line_id = receipt.id AND settlement.status = 'posted'
      )
  `;
}

router.get(path, requireAccountingAccess("settle_card_payouts"), async (req, res) => {
  const id = Number(req.params.id);
  if (!validId(id)) { res.status(400).json({ error: "Select a valid bank deposit." }); return; }
  const [deposit] = await db.select().from(deposits).where(eq(deposits.id, id));
  if (!deposit || Number(deposit.amount) <= 0) { res.status(404).json({ error: "Bank deposit not found." }); return; }
  const result = await db.execute(sql`
    SELECT receipt.id, original.entry_date AS date, original.description, receipt.debit AS amount
    ${eligibleReceipts(deposit.transactionDate)}
    ORDER BY original.entry_date DESC, receipt.id DESC LIMIT 100
  `);
  const [prior] = await db.select({ id: journals.id }).from(journals).where(and(
    eq(journals.referenceType, "accounting_card_settlement"), eq(journals.referenceId, id),
    eq(journals.status, "posted"), sql`${journals.reversalOfId} IS NULL`,
  ));
  res.json({ receipts: result.rows, postingId: prior?.id ?? null });
});

router.post(`${path}/preview`, requireAccountingAccess("settle_card_payouts"), async (req, res) => {
  const id = Number(req.params.id);
  const { statement, feeAmount } = req.body ?? {};
  const fee = parseLedgerAmount(feeAmount);
  if (!validId(id) || typeof statement !== "string" || Buffer.byteLength(statement, "utf8") > 32_000 || !fee) {
    res.status(400).json({ error: "Enter a fee and paste a receipt list of up to 32 KB." }); return;
  }
  const rows = statement.replace(/^\uFEFF/, "").split(/\r\n|\n|\r/)
    .map((line, index) => ({ line: line.trim(), row: index + 1 })).filter(({ line }) => line.length > 0);
  const header = rows.shift();
  if (!header || header.line.split(",").map((field) => field.trim().toLowerCase()).join(",") !== "receipt_id,amount" ||
      rows.length < 1 || rows.length > 100) {
    res.status(400).json({ error: "Use receipt_id,amount as the header and include 1 to 100 receipts." }); return;
  }
  const wanted = new Map<number, { expected: bigint; row: number }>();
  const issues: Array<{ row: number; message: string }> = [];
  for (const { line, row } of rows) {
    const cells = line.split(",").map((field) => field.trim());
    const receipt = Number(cells[0]);
    const amount = parseLedgerAmount(cells[1]);
    if (cells.length !== 2 || !/^\d+$/.test(cells[0]) || !validId(receipt) || !amount || amount.minorUnits <= 0n) {
      issues.push({ row, message: "Enter a receipt ID and a positive AED amount with up to two decimals." });
    } else if (wanted.has(receipt)) {
      issues.push({ row, message: "This receipt appears more than once." });
    } else {
      wanted.set(receipt, { expected: amount.minorUnits, row });
    }
  }

  const [deposit] = await db.select().from(deposits).where(eq(deposits.id, id));
  const net = parseLedgerAmount(deposit?.amount);
  if (!deposit || !net || net.minorUnits <= 0n || deposit.reconciliationStatus !== "unreconciled") {
    res.status(409).json({ error: "Choose an unmatched bank deposit." }); return;
  }

  type Receipt = { id: number; date: string; description: string; amount: string };
  const matching = wanted.size ? await db.execute<Receipt>(sql`
    SELECT receipt.id, original.entry_date AS date, original.description, receipt.debit AS amount
    ${eligibleReceipts(deposit.transactionDate)}
    AND receipt.id IN (${sql.join([...wanted.keys()].map((receiptId) => sql`${receiptId}`), sql`, `)})
  `) : null;
  const found = new Map(matching?.rows.map((receipt) => [receipt.id, receipt]) ?? []);
  const receipts: Receipt[] = [];
  let gross = 0n;
  for (const [id, { expected, row }] of wanted) {
    const actual = found.get(id);
    if (!actual) {
      issues.push({ row, message: `Receipt #${id} is missing, already settled or outside the deposit date.` });
    } else if (expected !== parseLedgerAmount(actual.amount)?.minorUnits) {
      issues.push({ row, message: `Receipt #${id} is AED ${actual.amount} in CAS. Check the statement amount.` });
    } else {
      gross += expected;
      receipts.push(actual);
    }
  }
  const difference = gross - fee.minorUnits - net.minorUnits;
  res.json({
    receipts, issues: issues.sort((first, second) => first.row - second.row),
    gross: formatMoney(gross), fee: formatMoney(fee.minorUnits), deposit: formatMoney(net.minorUnits),
    difference: formatMoney(difference), exact: issues.length === 0 && difference === 0n && gross < moneyLimit,
  });
});

router.post(path, requireAccountingAccess("settle_card_payouts"), async (req, res) => {
  const id = Number(req.params.id);
  const { receiptIds, feeAmount, feeAccountId, confirmed } = req.body ?? {};
  const fee = parseLedgerAmount(feeAmount);
  if (!validId(id) || confirmed !== true || !fee || !Array.isArray(receiptIds) || receiptIds.length < 1 ||
      receiptIds.length > 100 || !receiptIds.every(validId) || new Set(receiptIds).size !== receiptIds.length ||
      (fee.minorUnits !== 0n && !validId(feeAccountId))) {
    res.status(400).json({ error: "Select the confirmed card receipts and enter the fee and its account if applicable." });
    return;
  }
  try {
    const result = await db.transaction(async (tx) => {
      const [deposit] = await tx.select().from(deposits).where(eq(deposits.id, id)).for("update");
      const net = parseLedgerAmount(deposit?.amount);
      const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Dubai" }).format(new Date());
      if (!deposit || !net || net.minorUnits <= 0n || deposit.transactionDate > today) {
        throw new PaymentError("Choose a positive bank deposit received today or earlier.");
      }
      const [prior] = await tx.select({ id: journals.id }).from(journals).where(and(
        eq(journals.referenceType, "accounting_card_settlement"), eq(journals.referenceId, id),
        eq(journals.status, "posted"), sql`${journals.reversalOfId} IS NULL`,
      ));
      if (prior || deposit.reconciliationStatus !== "unreconciled") {
        throw new PaymentError("A match or settlement is already recorded for this deposit.");
      }
      await lockPaymentSources(tx, receiptIds);
      const available = await tx.execute<{ id: number; amount: string; accountId: number }>(sql`
        SELECT receipt.id, receipt.debit AS amount, receipt.account_id AS "accountId"
        ${eligibleReceipts(deposit.transactionDate)}
        AND receipt.id IN (${sql.join(receiptIds.map((receiptId) => sql`${receiptId}`), sql`, `)})
      `);
      if (available.rows.length !== receiptIds.length) throw new PaymentError("A selected receipt is unavailable. Refresh and review the payout.");
      const gross = available.rows.reduce((sum, receipt) => sum + parseLedgerAmount(receipt.amount)!.minorUnits, 0n);
      if (gross >= moneyLimit || gross - fee.minorUnits !== net.minorUnits) {
        throw new PaymentError("The receipts less the recorded fee must equal the bank deposit exactly.");
      }
      const [bank] = await tx.select({ accountId: accountsTable.id }).from(bankAccountsTable)
        .innerJoin(accountsTable, eq(bankAccountsTable.accountId, accountsTable.id))
        .where(and(eq(bankAccountsTable.id, deposit.bankAccountId), eq(bankAccountsTable.currency, "AED"),
          eq(bankAccountsTable.isActive, true), eq(accountsTable.type, "asset"), eq(accountsTable.isActive, true),
          sql`${accountsTable.code} NOT IN ('1000', '1010', '1100', '1200', '2110')`,
          sql`NOT EXISTS (
            SELECT 1 FROM accounting_bank_accounts other
            WHERE other.account_id = ${bankAccountsTable.accountId} AND other.id <> ${bankAccountsTable.id} AND other.is_active
          )`,
        ));
      if (!bank) throw new PaymentError("The bank ledger account is no longer eligible.");
      if (fee.minorUnits !== 0n) {
        const [expense] = await tx.select({ id: accountsTable.id }).from(accountsTable)
          .where(and(eq(accountsTable.id, feeAccountId), eq(accountsTable.type, "expense"), eq(accountsTable.isActive, true)));
        if (!expense) throw new PaymentError("Choose an active fee expense account.");
      }
      await assertOpenPeriod(tx, deposit.transactionDate);
      const actor = req.session.staffId!;
      const [journal] = await tx.insert(journals).values({
        entryDate: deposit.transactionDate, description: `Card payout for bank deposit #${id}`,
        source: "accounting_card_settlement", referenceType: "accounting_card_settlement", referenceId: id, createdBy: actor,
      }).returning();
      const [bankLine] = await tx.insert(lines).values({
        journalEntryId: journal.id, accountId: bank.accountId, debit: formatMoney(net.minorUnits),
      }).returning({ id: lines.id });
      const settlementLines: Array<typeof lines.$inferInsert> = [{
        journalEntryId: journal.id, accountId: available.rows[0].accountId, credit: formatMoney(gross),
      }];
      if (fee.minorUnits !== 0n) settlementLines.push({
        journalEntryId: journal.id, accountId: feeAccountId, debit: formatMoney(fee.minorUnits),
      });
      await tx.insert(lines).values(settlementLines);
      await tx.insert(settlements).values(receiptIds.map((receiptLineId) => ({ journalEntryId: journal.id, receiptLineId })));
      const [matched] = await tx.update(deposits).set({ reconciliationStatus: "reconciled", matchedJournalLineId: bankLine.id })
        .where(eq(deposits.id, id)).returning();
      await audit(tx, "reconcile", "bank_transaction", id, deposit, { ...matched, journalId: journal.id, receiptIds }, actor);
      return { journalId: journal.id, deposit: matched };
    });
    res.status(201).json(result);
  } catch (error) {
    if (error instanceof PaymentError) { res.status(error.status).json({ error: error.message }); return; }
    if (error instanceof Error && error.message === "ACCOUNTING_PERIOD_CLOSED") {
      res.status(409).json({ error: CLOSED_PERIOD_MESSAGE }); return;
    }
    throw error;
  }
});

export default router;
