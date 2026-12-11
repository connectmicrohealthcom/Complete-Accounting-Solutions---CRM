# Stage 3 accounting acceptance

The owner accepted the Stage 3 sandbox scope on 11 December 2026. The final signed-in test follows live setup. PR #29 is on hold and PR #30 is a draft.

[Stage 3 sandbox run](https://github.com/connectmicrohealthcom/Complete-Accounting-Solutions---CRM/actions/runs/48782200723)

## Verified with dummy data

- A wallet checkout of AED 105 reduced the wallet from AED 110 to AED 5. Reversing it restored AED 110, the gift-card balances and the stock quantity. Concurrent retries gave one successful reversal. A closed period blocked the reversal.
- The accounting rehearsal covered opening balances, invoices and bills, full and partial payments, refunds, VAT, bank matching, prepaid expiry, staff payables and stock. The trial balance totalled AED 6,124.58 in debits and AED 6,124.58 in credits.
- The payment gateway and e-invoicing rehearsals used test providers. Accounting continues to support manual payment approval.

## Live setup before the final test

| Setup | What to verify |
| --- | --- |
| Opening balances | Enter the approved opening date, trial balance and open customer and supplier items. Reconcile them to the signed-off schedules and account for existing CAS entries. |
| Users and permissions | Confirm the super admin and the people who may post, approve, reverse, reconcile, or reopen an accounting period. |
| VAT and prepaid policy | Enter the approved invoice and VAT settings, rounding and expiry posting rules. Review older wallet sales that have no recorded split before correcting them. |
| Payments and expiry | Map bank and card clearing accounts. Verify which gateway events show payment received and which show bank settlement. Set the expiry schedule. |
| E-invoicing | Configure the selected UAE-accredited provider. Verify invoice and credit-note delivery and record the provider responses in its test environment before enabling live delivery. |

[Accounting specification and owner approval](https://app.notion.com/p/3eb068c15cb48144b316d5226e24fffd)

## Final signed-in test

1. Sign in as the super admin and the accountant. Confirm approved actions are visible and another user is refused when trying an action they lack permission for.
2. Reconcile opening balances and open items against the approved schedules. Compare the trial balance and dated cash and accrual reports to the accountant's expectations.
3. Review a sample invoice, supplier bill and credit note. Record and approve a partial then final payment, and check the outstanding balance, VAT and rounding at each step.
4. Match a confirmed bank or card settlement and review a small difference manually. Confirm the prepaid and staff payable balances clear only once.
5. Verify the first approved e-invoice and credit-note provider responses and the scheduled expiry record. Record the review date, reviewer and any mismatches before closing Stage 3.
