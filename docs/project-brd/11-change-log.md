# Change Log

## 11 December 2026 — Salon prepaid posting test integration

- Package, membership and gift-card purchase routes create a liability in the test environment. Package and membership service use recognizes the allocated paid amount using a sale-time snapshot of included services.
- Direct wallet redemption and POS wallet checkout consume the same gift-card credit. For the test configuration, gift-card cash value is released in proportion to the face value used. An AED 100 payment for AED 120 in credits releases AED 25 when AED 30 in credits are used.
- Confirmed refunds and expiry in the prepaid ledger close the unused balance. Gift-card closure also removes the corresponding unused credit from the wallet.
- This integration is enabled for tests and opt-in development. Automatic expiry scheduling, booking-deposit hooks and coordinated undo of salon use still need work.

## 11 December 2026 — Apply a customer deposit to an invoice

- Link a deposit to a saved customer and select one of that customer's posted invoices. The application reduces the outstanding deposit and receivable together.
- Respect amounts reserved by pending payments, match the saved customer, and prevent duplicate applications. The application creates no extra accrued revenue and does not change invoice VAT.
- Cash-basis profit and loss includes the applied amount. Reversing the application restores both balances.

## 11 December 2026 — E-invoice test workflow

- Test a posted customer invoice and a linked credit note with sample business identities and simulated provider responses.
- Keep rejected and accepted attempts, preserve document totals, prevent duplicate acceptance, and require acceptance of the original invoice before its credit note.
- The test screen runs only in test environments or explicitly enabled development environments. The test payload is for CAS acceptance testing. It does not issue a statutory invoice, contact a provider or post accounting entries.

## 11 December 2026 — Customer and supplier VAT defaults

- Save a VAT code, price entry mode and rounding preference for a named customer or supplier. The user can review or override copied values before posting.
- Link the receivable or payable journal line to the saved party. Changing defaults leaves saved and posted documents as recorded.

## 11 December 2026 — Card payout receipt preview

- Paste a list with CAS receipt IDs and AED amounts to check it against a bank deposit and fee. The preview flags duplicates, missing receipts and amount mismatches.
- An exact result selects the matching receipts for review. Posting continues to require confirmation and fresh ledger checks.

## 10 December 2026 — Bad-debt write-offs and further accounting permissions

- Approved write-offs reduce unpaid customer balances and record the expense in a selected bad-debt account. The entry leaves VAT as originally posted. A reversal restores the customer balance.
- Administrators can delegate or revoke period closing, bank actions and manual journal access. Existing manager access remains the default until an administrator changes a grant.

## 10 December 2026 — Internal stock movements

- Record deliveries, service use, returns, damage, shortages and counts with dates and references. Review the quantity before and after each change.
- Stock writes and their history commit together. Existing product edits and POS changes enter the same history. The new internal workflow prevents negative quantities.
- This is a quantity record. Inventory valuation and its financial rules remain separate.

## 10 December 2026 — Prepaid liability ledger

- Record confirmed cash or bank receipts for booking deposits, gift cards, wallet credits, packages and memberships against their liability accounts.
- Post reviewed use, refunds and expiry against the existing balance. The selected account records the approved destination, with no assumed treatment for expiry.
- Unique references, transactional balance checks and reversal guards prevent duplicate receipts or overuse. The prepaid ledger records these movements manually while the salon workflow links and live VAT treatment are pending.

## 10 December 2026 — Staff payables and salary settlement

- Record a confirmed cash or bank tip from an existing tip record, and book an approved commission for an employee and pay period.
- Pay the liability separately or with salary. A payout settles the same liability once and records the payroll portion in the existing wage payment history.
- Staff payout reversals reopen the linked payables and offset the payroll record. Permission checks, overlap controls and the audit trail cover the workflow.
- Cash-basis reporting recognizes commission and salary expense when paid. Tips held for staff remain liabilities until paid.

## 10 December 2026 — Manual card payouts

- An authorized user can confirm the receipts and fee listed on a processor statement. CAS matches the resulting journal to the bank deposit only if the net amount is exact.
- A confirmed payout moves the gross amount out of card clearing and records the bank deposit and fee. Cash-basis profit and loss recognizes the settled activity on the payout date.
- Settled receipts cannot be used twice. Reverse a payout after unmatching it to release the original receipts. Processor-specific automatic matching and net-refund statements require further integration.

## 10 December 2026 — Split payments

- Allocate one receipt or transfer to several open customer balances or several supplier balances. A person confirms which balances belong to that payment.
- Reserve the amounts together, approve or reverse the group as one transaction, and post a single cash or bank line for matching.
- Cash-basis reporting and refunds follow the individual allocations.

## 10 December 2026 — Refund recording and reversal

- A payment approver can record a confirmed full or partial refund against an approved payment using cash or a mapped AED bank account.
- The original open balance is restored by the refund. Separate, linked account credits reduce the amount owed and account for VAT as appropriate.
- Over-refunds, duplicate requests, closed periods, and payment reversals with active refunds are guarded. Matched refunds use the existing bank reconciliation controls.
- Cash-basis reporting includes refunds where the original document payment and refund are both within its cash and bank coverage.

## 10 December 2026 — Delegated accounting permissions

- Assign individual finance managers permission to post or reverse documents, post credits, configure VAT, post opening balances, reopen periods, or view audit history. The application checks grants at the API and records changes in Audit Trail.
- Authorized staff can extend a dated gift card or membership with a reason. Extensions preserve balances and usage data.
- Existing payment approval stays separately assignable. Other role-based permissions retain their released behavior.

## 10 December 2026 — Document credits and cash-basis profit and loss

- Post internal credits against unpaid invoices or bills using the original ledger and VAT accounts. Credit posting respects closed periods and payment reservations and records the reason, amount and journal. Credit reversals restore the outstanding balance.
- Cash-basis profit and loss covers posted sales and expenses paid through cash or an AED bank account, and approved invoice or bill payments through those accounts. It includes payment and credit reversals on their effective dates and reports excluded journal activity. Card clearing requires an agreed settlement workflow.
- Internal credits leave statutory issuance, provider delivery and refunds for separately approved workflows.

## 10 December 2026 — Accounting audit history

- Administrators can review recorded accounting changes by Dubai date, including who performed each action and the recorded reason for reopening a period.
- Export the loaded event list as CSV. The audit view displays event metadata and leaves internal before and after payloads in the database.
## 10 December 2026 — CAS-ACC-011 opening balance import

- Preview and post a balanced AED opening journal on an accountant-approved date. Require an administrator and record the confirmation in the accounting audit trail.
- Use an optional CSV detail column to identify each unpaid invoice and bill separately. Their balances are available in Payments.
- Reject closed dates, overlaps with earlier or same-day posted entries and repeat imports with a different request. This workflow is for a clean opening ledger. Existing CAS ledger history needs reconciliation before any live cutover.

## 10 December 2026 — CAS-ACC-010 accrual statements

- Add a Statements tab with date ranges for profit and loss and an as-of date for the balance sheet. Display revenue, expenses, assets, liabilities, equity and unclosed profit.
- Use the posted ledger, including reversals on their effective dates. Cash-basis statements require separate receipt and payment recognition rules.

## 10 December 2026 — CAS-ACC-009 bank withdrawals and reopening periods

- Compare bank withdrawals to exact credits in the mapped bank account and require a person to confirm every match. Deposits continue to match debits.
- Allow an administrator to reopen a closed period with a recorded reason. Postings still respect any other closed period covering the date.

## 10 December 2026 — CAS-ACC-008 VAT and document posting

- Apply one VAT code per AED customer invoice or supplier bill. Capture inclusive or exclusive prices, review rounded amounts, and map input and output VAT to configured ledger accounts.
- Post the reviewed draft as a balanced journal in an open period. Posting locks the draft, records the actor and makes the receivable or payable available for full or partial payments. A retry returns the original journal.
- Posting records the document internally. Tax invoice issuance, statutory credit notes, VAT filing and delivery through a UAE accredited service provider are separate from this workflow.

## 10 December 2026 — CAS-ACC-006 invoice and supplier bill drafts

- Add a Documents tab to create and edit customer invoice and supplier bill drafts, including custom headings, dates, references and exact AED line amounts.
- Record edits in the accounting audit trail. Retry keys prevent duplicate drafts and revision checks protect concurrent edits.
- Draft totals are before VAT. Drafts are saved for review and leave the posted ledger unchanged. Posting, live invoice issuance, and UAE e-invoicing remain subsequent work.



## 10 December 2026 — CAS-ACC-007 manual bank deposit matching

- Configure AED bank accounts and record incoming deposits. Review eligible exact matches before confirming or removing a match.
- Require the same bank ledger account and amount, prevent reusing a journal line, and keep the confirmation and removal in the audit trail. Review differences manually.
- Keep reconciliation separate from journal posting. Card clearing does not qualify as a bank deposit.


## 10 December 2026 — CAS-ACC-005 payment recording and approval

- Record full or partial payments against posted receivable or payable journal lines. Show the amount still owed and how much is reserved by pending payments.
- The existing administrator role can approve payments and delegate approval to named finance managers. Approval posts a balanced journal and logs the approver. Cancellation releases a pending reservation. A payment journal reversal restores the outstanding amount and retains the original audit record.
- Record card receipts through card clearing. The payment workflow makes no gateway calls and leaves bank payout matching to the reconciliation workflow.
- Only isolated test fixtures contain dummy balances. Live opening balances and invoice or supplier-bill issuance are independent of this workflow. Existing legacy allocations require review before transitioning their source lines to this workflow.


## 10 December 2026 — CAS-ACC-004 opening-balance preflight

- Preview a standard CSV against the current chart of accounts. Flag unknown or inactive accounts, duplicate rows, invalid amounts and mismatched totals. The API balances accepted rows in integer minor units.
- Keep the preview read-only. Posting an opening batch requires approval of the cutover date, accounting basis, and schedules that reconcile the existing ledger, open receivables, payables and stock.


## 10 December 2026 — CAS-ACC-003 period controls and ledger drill-down

- Add a Periods tab for validating date ranges and confirming a close under the existing administrator and manager permissions.
- Enforce the existing closed-period policy on manual journals, reversals, POS sales and expenses. A closed period returns a conflict. The record, journal and related changes roll back together when posting is blocked.
- Close and posting transactions coordinate in PostgreSQL. Posted journals and reversed originals are included according to their recorded entry dates. Close checks balance and line count, records the actor and timestamp, and writes an audit record.
- Explicit posting retries return the original sale or expense journal, preserving its link after reversal and period close.
- Trial balance account names open the matching posted and reversed journal entries. Journal history shows the source reference where available.
- Fiscal calendar, reopening permissions, opening balances, VAT, settlement recognition and inventory costing remain subject to approval.


## 10 December 2026 — CAS-ACC-002 manual journals

- Expose the existing manual journal posting workflow on the Accounting page and show reversed journals in journal history.
- Validate line precision and active accounts before posting. Check balanced amounts in integer minor units before writing entries, lines and audit records in one transaction.
- Stage 3 smoke verifies exact decimal posting and rejection of sub-cent amounts.

## 10 December 2026 — CAS-ACC-001 posted-journal reporting

- Keep the original posting and its offsetting reversal in the ledger reports on their own effective dates, per DEC-023 and DEC-024.
- Apply the trial-balance date range to journal lines before joining the chart of accounts. Calculate net profit as revenue less expenses.
- Lock the original journal row during reversal to prevent concurrent duplicate reversals.
- The Stage 3 smoke covers two concurrent reversal requests, historical profit and balance-sheet results, and an empty trial-balance date range.

## 10 December 2026 — CAS-SEC-002 staff account controls

- Enforce administrator authorization for staff account mutations. Preserve the authenticated directory and schedule routes.
- Save rotated passwords from the existing Staff Directory editor and reject sessions issued before the rotation. Check current role and active status on protected requests. Users with sessions from an earlier version need to sign in when this change first deploys.
- Stage 0 smoke covers administrator rotation, a denied staff-management request, rejection of the prior session on a second API instance and sign-in with the new password.

## 10 December 2026 — CAS-SEC-001 and ISS-007

- Database access hardening adds a version-controlled Supabase grant migration. CAS continues to use its direct PostgreSQL connection.
- Production session durability moves Express sessions from process memory to PostgreSQL in a private schema. Logout propagates storage errors and the Stage 0 CI smoke test exercises the same signed session and logout across two API processes.
- The Stage 2 smoke test runs its mock notification cycle at a fixed Dubai business time and checks both fixture notifications. Previously running before 09:00 Dubai time caused the birthday assertion to fail.
- Apply the database schema before starting the updated API. Track the evidence for each deployed change in the project tracker.

## 2026-09-30
- Project identity confirmed as Complete Accounting Solutions rather than Layal Al Zahra.
- Vercel SPA routing fixed.
- Cross-origin production session handling fixed.
- Development login verified.
- Visible CRM branding changed to Complete Accounting Solutions.
- Product direction expanded from salon-only CRM to modular Salon + CRM + Accounting platform.
- BRD control structure created with current-state, module, architecture, data, security, roadmap, issue, decision, operations and test documentation.
- Historical Layal-specific requirements retained as source context only.

## Rule for future entries
Every entry must state:
- date
- change
- affected modules
- schema/API impact
- deployment impact
- test status
- related issue/decision IDs
