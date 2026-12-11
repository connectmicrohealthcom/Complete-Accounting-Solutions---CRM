import { Router, type IRouter } from "express";
import { sql } from "drizzle-orm";
import { db } from "@workspace/db";
import { isCalendarDate } from "../services/accounting";

const router: IRouter = Router();

type Summary = {
  revenue: Array<{ code: string; name: string; amount: number }>;
  expenses: Array<{ code: string; name: string; amount: number }>;
  totalRevenue: string;
  totalExpenses: string;
  excludedPostings: number;
  clearingReceipts: number;
  excludedRefunds: number;
};

router.get("/accounting/cash-profit-loss", async (req, res) => {
  const from = req.query.from ?? "1900-01-01";
  const to = req.query.to ?? "2999-12-31";
  if (!isCalendarDate(from) || !isCalendarDate(to) || from > to) {
    res.status(400).json({ error: "Select a valid start and end date." });
    return;
  }

  const result = await db.execute<Summary>(sql`
    WITH cash_accounts AS (
      SELECT id FROM accounts WHERE code IN ('1000', '1020')
      UNION
      SELECT bank.account_id FROM accounting_bank_accounts bank
      JOIN accounts account ON account.id = bank.account_id
      WHERE bank.currency = 'AED' AND account.code <> '1010'
    ),
    journal_events AS (
      SELECT id, COALESCE(reversal_of_id, id) AS original_id, entry_date,
        CASE WHEN reversal_of_id IS NULL THEN 1 ELSE -1 END AS direction
      FROM journal_entries
      WHERE status IN ('posted', 'reversed') AND entry_date <= ${to}
    ),
    settled_receipts AS (
      SELECT receipt.journal_entry_id AS receipt_journal_id, event.id AS event_id, event.entry_date, event.direction
      FROM cas_private.accounting_card_settlement_lines match
      JOIN journal_lines receipt ON receipt.id = match.receipt_line_id
      JOIN journal_events event ON event.original_id = match.journal_entry_id
    ),
    document_accounts AS (
      SELECT document.id, control.id AS source_line_id, pnl.account_id,
        (control.debit + control.credit) AS gross,
        (pnl.debit + pnl.credit) AS net,
        CASE WHEN document.kind = 'customer_invoice' THEN 1 ELSE -1 END AS direction
      FROM cas_private.accounting_document_drafts document
      JOIN journal_lines control ON control.journal_entry_id = document.journal_entry_id
      JOIN accounts control_account ON control_account.id = control.account_id AND control_account.code IN ('1100', '2000')
      JOIN journal_lines pnl ON pnl.journal_entry_id = document.journal_entry_id
      JOIN accounts pnl_account ON pnl_account.id = pnl.account_id AND pnl_account.type IN ('revenue', 'expense')
    ),
    document_events AS (
      SELECT document.id AS document_id, event.id AS event_id, event.entry_date,
        event.direction * payment.amount AS paid, 0::numeric AS credit, 0::numeric AS credit_net
      FROM cas_private.accounting_payments payment
      JOIN cash_accounts funds ON funds.id = payment.funds_account_id
      JOIN document_accounts document ON document.source_line_id = payment.source_line_id
      LEFT JOIN cas_private.accounting_payment_batches batch ON batch.id = payment.batch_id
      JOIN journal_events event ON event.original_id = COALESCE(payment.posting_id, batch.posting_id)
      UNION ALL
      SELECT document.id, event.event_id, event.entry_date,
        event.direction * payment.amount, 0::numeric, 0::numeric
      FROM cas_private.accounting_payments payment
      JOIN accounts funds ON funds.id = payment.funds_account_id AND funds.code = '1010'
      LEFT JOIN cas_private.accounting_payment_batches batch ON batch.id = payment.batch_id
      JOIN document_accounts document ON document.source_line_id = payment.source_line_id
      JOIN settled_receipts event ON event.receipt_journal_id = COALESCE(payment.posting_id, batch.posting_id)
      UNION ALL
      SELECT document.id, event.id, event.entry_date,
        -event.direction * refund.amount, 0::numeric, 0::numeric
      FROM cas_private.accounting_refunds refund
      JOIN cash_accounts refund_funds ON refund_funds.id = refund.funds_account_id
      JOIN cas_private.accounting_payments payment ON payment.id = refund.payment_id
      JOIN cash_accounts original_funds ON original_funds.id = payment.funds_account_id
      JOIN document_accounts document ON document.source_line_id = payment.source_line_id
      JOIN journal_events event ON event.original_id = refund.journal_entry_id
      UNION ALL
      SELECT credit.document_id, event.id, event.entry_date, event.direction * credit.amount, 0::numeric, 0::numeric
      FROM cas_private.accounting_credits credit
      JOIN journal_events event ON event.original_id = credit.journal_entry_id
      WHERE credit.purpose = 'prepaid_application'
      UNION ALL
      SELECT credit.document_id, event.id, event.entry_date,
        0::numeric, event.direction * credit.amount, event.direction * (credit.amount - credit.vat)
      FROM cas_private.accounting_credits credit
      JOIN journal_events event ON event.original_id = credit.journal_entry_id
      WHERE credit.purpose = 'credit'
    ),
    document_totals AS (
      SELECT document.*, event.event_id, event.entry_date,
        SUM(event.paid) OVER history AS paid_total,
        SUM(event.credit) OVER history AS credit_total,
        SUM(event.credit_net) OVER history AS credit_net_total
      FROM document_events event
      JOIN document_accounts document ON document.id = event.document_id
      WINDOW history AS (PARTITION BY document.id ORDER BY event.entry_date, event.event_id ROWS UNBOUNDED PRECEDING)
    ),
    recognition AS (
      SELECT *, COALESCE(ROUND(paid_total * (net - credit_net_total) / NULLIF(gross - credit_total, 0), 2), 0) AS realized
      FROM document_totals
    ),
    document_postings AS (
      SELECT account_id, entry_date,
        direction * (realized - LAG(realized, 1, 0::numeric) OVER (PARTITION BY id ORDER BY entry_date, event_id)) AS amount
      FROM recognition
    ),
    direct_postings AS (
      SELECT line.account_id, event.entry_date, line.credit - line.debit AS amount
      FROM journal_events event
      JOIN journal_entries original ON original.id = event.original_id
      JOIN journal_lines line ON line.journal_entry_id = event.id
      WHERE original.reference_type IN ('sale', 'expense', 'accounting_card_settlement', 'accounting_staff_payout')
        AND EXISTS (
          SELECT 1 FROM journal_lines funds JOIN cash_accounts account ON account.id = funds.account_id
          WHERE funds.journal_entry_id = event.id
        )
    ),
    settled_sales AS (
      SELECT line.account_id, event.entry_date, event.direction * (line.credit - line.debit) AS amount
      FROM settled_receipts event JOIN journal_entries sale ON sale.id = event.receipt_journal_id
      JOIN journal_lines line ON line.journal_entry_id = sale.id
      WHERE sale.reference_type = 'sale'
    ),
    settled_commissions AS (
      SELECT expense.account_id, event.entry_date, -event.direction * payable.amount AS amount
      FROM cas_private.accounting_staff_payouts payout
      JOIN journal_events event ON event.original_id = payout.journal_entry_id
      JOIN cas_private.accounting_staff_payables payable ON payable.id = ANY(payout.payable_ids)
      JOIN journal_lines expense ON expense.journal_entry_id = payable.journal_entry_id
      JOIN accounts account ON account.id = expense.account_id AND account.type = 'expense'
      WHERE payable.kind = 'commission' AND expense.debit > 0
    ),
    prepaid_service_postings AS (
      SELECT event.id AS event_id, revenue.id AS account_id, event.entry_date, event.direction * movement.amount AS amount
      FROM journal_events event
      JOIN journal_entries original ON original.id = event.original_id AND original.reference_type IN ('salon_prepaid_use', 'salon_package_use', 'salon_membership_use', 'salon_gift_card_use', 'sale')
      JOIN cas_private.accounting_prepaid_movements movement ON movement.journal_entry_id = original.id AND movement.movement = 'use'
      JOIN cas_private.accounting_prepaid_balances prepaid ON prepaid.id = movement.balance_id
      JOIN accounts revenue ON revenue.code = '4000'
      WHERE prepaid.operational_sale_id IS NOT NULL AND EXISTS (
        SELECT 1 FROM journal_lines receipt JOIN cash_accounts funds ON funds.id = receipt.account_id
        WHERE receipt.journal_entry_id = prepaid.journal_entry_id AND receipt.debit > 0
      )
    ),
    recognized AS (
      SELECT account_id, amount FROM document_postings WHERE entry_date >= ${from}
      UNION ALL
      SELECT account_id, amount FROM direct_postings WHERE entry_date >= ${from}
      UNION ALL
      SELECT account_id, amount FROM settled_sales WHERE entry_date >= ${from}
      UNION ALL
      SELECT account_id, amount FROM settled_commissions WHERE entry_date >= ${from}
      UNION ALL
      SELECT account_id, amount FROM prepaid_service_postings WHERE entry_date >= ${from}
    ),
    report AS (
      SELECT account.code, account.name, account.type,
        SUM(CASE WHEN account.type = 'expense' THEN -recognized.amount ELSE recognized.amount END) AS amount
      FROM recognized JOIN accounts account ON account.id = recognized.account_id
      WHERE account.type IN ('revenue', 'expense')
      GROUP BY account.id
      HAVING SUM(recognized.amount) <> 0
    ),
    uncovered AS (
      SELECT event.id, original.reference_type
      FROM journal_events event JOIN journal_entries original ON original.id = event.original_id
      WHERE event.entry_date >= ${from}
        AND original.reference_type IS DISTINCT FROM 'accounting_document'
        AND original.reference_type IS DISTINCT FROM 'accounting_credit'
        AND original.reference_type IS DISTINCT FROM 'accounting_card_settlement'
        AND original.reference_type IS DISTINCT FROM 'accounting_staff_payable'
        AND original.reference_type IS DISTINCT FROM 'accounting_staff_payout'
        AND NOT EXISTS (
          SELECT 1 FROM prepaid_service_postings covered WHERE covered.event_id = event.id
        )
        AND NOT (original.reference_type IS NOT DISTINCT FROM 'sale' AND EXISTS (
          SELECT 1 FROM settled_receipts card WHERE card.receipt_journal_id = original.id
          GROUP BY card.receipt_journal_id HAVING SUM(card.direction) > 0
        ))
        AND NOT (COALESCE(original.reference_type, '') IN ('sale', 'expense') AND EXISTS (
          SELECT 1 FROM journal_lines funds JOIN cash_accounts account ON account.id = funds.account_id
          WHERE funds.journal_entry_id = event.id
        ))
        AND EXISTS (
          SELECT 1 FROM journal_lines line JOIN accounts account ON account.id = line.account_id
          WHERE line.journal_entry_id = event.id AND account.type IN ('revenue', 'expense')
        )
    )
    SELECT
      COALESCE(jsonb_agg(jsonb_build_object('code', code, 'name', name, 'amount', amount) ORDER BY code)
        FILTER (WHERE type = 'revenue'), '[]'::jsonb) AS revenue,
      COALESCE(jsonb_agg(jsonb_build_object('code', code, 'name', name, 'amount', amount) ORDER BY code)
        FILTER (WHERE type = 'expense'), '[]'::jsonb) AS expenses,
      COALESCE(SUM(amount) FILTER (WHERE type = 'revenue'), 0) AS "totalRevenue",
      COALESCE(SUM(amount) FILTER (WHERE type = 'expense'), 0) AS "totalExpenses",
      (SELECT COUNT(*)::int FROM uncovered) AS "excludedPostings",
      (
        SELECT COUNT(DISTINCT event.id)::int
        FROM journal_events event
        JOIN journal_entries original ON original.id = event.id
        JOIN journal_lines receipt ON receipt.journal_entry_id = original.id
        JOIN accounts funds ON funds.id = receipt.account_id AND funds.code = '1010'
        WHERE original.reference_type IN ('sale', 'accounting_payment', 'accounting_payment_batch')
          AND receipt.debit > 0 AND event.entry_date >= ${from}
          AND NOT EXISTS (
            SELECT 1 FROM journal_events reversal WHERE reversal.original_id = original.id AND reversal.direction = -1
          )
          AND NOT EXISTS (
            SELECT 1 FROM settled_receipts card WHERE card.receipt_journal_id = original.id
            GROUP BY card.receipt_journal_id HAVING SUM(card.direction) > 0
          )
      ) AS "clearingReceipts",
      (
        SELECT COUNT(*)::int
        FROM cas_private.accounting_refunds refund
        JOIN cas_private.accounting_payments payment ON payment.id = refund.payment_id
        JOIN journal_events event ON event.id = refund.journal_entry_id
        WHERE event.entry_date >= ${from}
          AND NOT EXISTS (
            SELECT 1 FROM document_accounts document JOIN cash_accounts funds ON funds.id = payment.funds_account_id
            JOIN cash_accounts refund_funds ON refund_funds.id = refund.funds_account_id
            WHERE document.source_line_id = payment.source_line_id
          )
      ) AS "excludedRefunds"
    FROM report
  `);

  const row = result.rows[0];
  res.json({
    ...row,
    totalRevenue: Number(row.totalRevenue),
    totalExpenses: Number(row.totalExpenses),
    netProfit: Number(row.totalRevenue) - Number(row.totalExpenses),
  });
});

export default router;
