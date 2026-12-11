import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import bcrypt from "bcryptjs";
import pg from "pg";
import { eq } from "drizzle-orm";
import { clientsTable, db, pool as expiryPool, staffTable, workingHoursTable } from "@workspace/db";
import { runSalonPrepaidExpiry } from "../../artifacts/api-server/src/services/accounting-prepaid-movements";
import { smokeAccountingPayments } from "./stage3-payments-smoke";

const base=process.env.SMOKE_BASE_URL??"http://127.0.0.1:5001";
let cookie="";
async function request<T=any>(path:string,options:RequestInit={}):Promise<T>{const headers:any={"Content-Type":"application/json",...(options.headers??{})};if(cookie)headers.Cookie=cookie;const r=await fetch(base+path,{...options,headers});const set=r.headers.get("set-cookie");if(set)cookie=set.split(";")[0];const d=await r.json().catch(()=>({}));if(!r.ok)throw new Error(`${path} ${r.status}: ${JSON.stringify(d)}`);return d as T;}
function post(path: string, body?: object) {
  return fetch(base + path, {
    method: "POST",
    headers: { "Content-Type": "application/json", cookie },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

async function expectStatus(response: Response, expected: number, operation: string) {
  if (response.status !== expected) {
    throw new Error(`${operation}: expected ${expected}, got ${response.status}: ${await response.text()}`);
  }
}

async function main(){
 const email="stage3-admin@completeaccounting.test", password="stage3-ci-password";
 const pool=new pg.Pool({connectionString:process.env.DATABASE_URL});
 const hash=await bcrypt.hash(password,10);
 await pool.query(`INSERT INTO staff (name,email,password_hash,role,is_active) VALUES ('Stage 3 Admin',$1,$2,'admin',true) ON CONFLICT (email) DO UPDATE SET password_hash=EXCLUDED.password_hash,role='admin',is_active=true`,[email,hash]);
 const managerEmail = "stage3-payment-manager@completeaccounting.test";
 const managerRow = await pool.query<{ id: number }>(`INSERT INTO staff (name,email,password_hash,role,is_active)
   VALUES ('Stage 3 Payment Manager',$1,$2,'manager',true)
   ON CONFLICT (email) DO UPDATE SET password_hash=EXCLUDED.password_hash,role='manager',is_active=true
   RETURNING id`, [managerEmail, hash]);
 await pool.end();
 const login = await request<{ user: { id: number } }>("/api/auth/login", { method: "POST", body: JSON.stringify({ email, password }) });
 const accounts=await request<any[]>("/api/accounting/accounts");
 const revenue=accounts.find((a:any)=>a.code==="4000"), cash=accounts.find((a:any)=>a.code==="1000");
 if(!revenue||!cash)throw new Error("Default chart of accounts missing");
 const openingPreview = "/api/accounting/opening-balances/preview";
 const journalCount = (await request<unknown[]>("/api/accounting/journals")).length;
 const balancedPreview = await post(openingPreview, {
   csv: '\uFEFFaccount_code,debit,credit\r\n"1000","120.05",\r\n3000,,120.05',
 });
 await expectStatus(balancedPreview, 200, "Balanced opening preview");
 const balanced = await balancedPreview.json() as { balanced: boolean; difference: string; rows: unknown[] };
 if (!balanced.balanced || balanced.difference !== "0.00" || balanced.rows.length !== 2) {
   throw new Error("Opening preview did not accept the exact balanced amounts");
 }
 const invalidPreview = await post(openingPreview, {
   csv: "account_code,debit,credit\n1000,120.05,\n1000,1,\n999999,1,\n3000,,120.001",
 });
 await expectStatus(invalidPreview, 200, "Opening preview issues");
 const invalid = await invalidPreview.json() as { balanced: boolean; issues: Array<{ row: number }> };
 if (invalid.balanced || invalid.issues.map((entry) => entry.row).join(",") !== "3,4,5") {
   throw new Error("Opening preview did not identify duplicate, unmapped and sub-cent rows");
 }
 const unequal = await post(openingPreview, { csv: "account_code,debit,credit\n1000,2.03,\n3000,,1.01" });
 await expectStatus(unequal, 200, "Unbalanced opening preview");
 const difference = await unequal.json() as { balanced: boolean; difference: string };
 if (difference.balanced || difference.difference !== "1.02") throw new Error("Opening preview mismatch must be exact");
 if ((await request<unknown[]>("/api/accounting/journals")).length !== journalCount) {
   throw new Error("Opening preview must leave the ledger unchanged");
 }

 const today=new Date().toISOString().slice(0,10);
 const draftsPath = "/api/accounting/document-drafts";
 const invoiceInput = {
   requestKey: randomUUID(),
   kind: "customer_invoice",
   heading: "Customer invoice review",
   partyName: "Dummy customer",
   documentDate: today,
   dueDate: today,
   lines: [{ description: "Service", amount: "12.10" }, { description: "Second service", amount: "0.99" }],
 };
 const ledgerBeforeDrafts = (await request<unknown[]>("/api/accounting/journals")).length;
 const created = await post(draftsPath, invoiceInput);
 await expectStatus(created, 201, "Create customer invoice draft");
 const invoice = await created.json() as { id: number; version: number; subtotal: string };
 assert.equal(invoice.subtotal, "13.09");
 const replayed = await post(draftsPath, invoiceInput);
 await expectStatus(replayed, 200, "Replay creates no duplicate draft");
 assert.equal((await replayed.json() as { id: number }).id, invoice.id);
 await expectStatus(await post(draftsPath, {
   ...invoiceInput, requestKey: randomUUID(), kind: "supplier_bill",
   lines: [{ description: "Supply", amount: "5.001" }],
 }), 400, "Reject sub-cent draft amount");
 const bill = await post(draftsPath, {
   ...invoiceInput, requestKey: randomUUID(), kind: "supplier_bill", heading: "Supplier bill review", partyName: "Dummy supplier",
 });
 await expectStatus(bill, 201, "Create supplier bill draft");
 const editDraft = () => fetch(`${base}${draftsPath}/${invoice.id}`, {
   method: "PUT",
   headers: { "Content-Type": "application/json", cookie },
   body: JSON.stringify({ ...invoiceInput, version: invoice.version, heading: "Updated draft heading" }),
 });
 await expectStatus(await editDraft(), 200, "Edit a draft");
 await expectStatus(await editDraft(), 409, "Reject stale draft revision");
 const saved = await request<Array<{ id: number; kind: string; heading: string; version: number }>>(draftsPath);
 assert.equal(saved.find((item) => item.id === invoice.id)?.heading, "Updated draft heading");
 assert.equal(saved.find((item) => item.id === invoice.id)?.version, 2);
 assert.ok(saved.some((item) => item.kind === "supplier_bill"));
 assert.equal((await request<unknown[]>("/api/accounting/journals")).length, ledgerBeforeDrafts);

 const taxCodes = await request<Array<{ id: number; code: string }>>("/api/accounting/tax-codes");
 const vatCode = taxCodes.find((code) => code.code === "VAT5")!;
 const expenseAccount = accounts.find((account) => account.code === "6000")!;
 const profilesPath = "/api/accounting/vat-parties";
 type VatProfile = { id: number; name: string; preset: { taxCodeId: number | null; taxMode: "exclusive" | "inclusive"; roundVat: boolean } };
 const customerInput = {
   requestKey: randomUUID(), name: "Stage 3 VAT customer", type: "customer", taxCodeId: vatCode.id,
   taxMode: "exclusive", roundVat: false,
 };
 const savedParties = await Promise.all([post(profilesPath, customerInput), post(profilesPath, customerInput)]);
 assert.deepEqual(savedParties.map((response) => response.status).sort(), [200, 201]);
 const vatCustomer = await savedParties[0].json() as VatProfile;
 const vendor = await request<VatProfile>(profilesPath, {
   method: "POST", body: JSON.stringify({ ...customerInput, requestKey: randomUUID(), name: "Stage 3 VAT supplier",
     type: "vendor", taxMode: "inclusive", roundVat: true }),
 });
 const contacts = await request<VatProfile[]>(profilesPath);
 assert.equal(contacts.find((item) => item.id === vatCustomer.id)?.preset.taxCodeId, vatCode.id);
 assert.equal(contacts.find((item) => item.id === vendor.id)?.preset.taxMode, "inclusive");
 await expectStatus(await post(draftsPath, { ...invoiceInput, counterpartyId: vendor.id, partyName: vendor.name, requestKey: randomUUID() }),
   400, "Reject linking a supplier to a customer invoice");

 const taxable = await post(draftsPath, {
   ...invoiceInput, requestKey: randomUUID(), ...vatCustomer.preset, counterpartyId: vatCustomer.id, partyName: vatCustomer.name,
   lines: [{ description: "Service", amount: "100.00" }],
 });
 await expectStatus(taxable, 201, "Create VAT-exclusive invoice");
 type TaxDocument = { id: number; version: number; journalEntryId: number; totals: Record<string, unknown> };
 const taxableInvoice = await taxable.json() as TaxDocument;
 assert.deepEqual(taxableInvoice.totals, { net: "100.00", vat: "5.00", total: "105.00", rate: "5.0000", code: "VAT5", requiresRounding: false });
 const invoicePosting = `${draftsPath}/${taxableInvoice.id}/post`;
 const postingPayload = { version: taxableInvoice.version, ledgerAccountId: revenue.id };
 const concurrentPosts = await Promise.all([post(invoicePosting, postingPayload), post(invoicePosting, postingPayload)]);
 const postedInvoices: TaxDocument[] = [];
 for (const response of concurrentPosts) {
   await expectStatus(response, 200, "Post invoice once across concurrent requests");
   postedInvoices.push(await response.json() as TaxDocument);
 }
 assert.equal(postedInvoices[0].journalEntryId, postedInvoices[1].journalEntryId);
 const inclusive = await post(draftsPath, {
   ...invoiceInput, requestKey: randomUUID(), ...vendor.preset, kind: "supplier_bill",
   counterpartyId: vendor.id, partyName: vendor.name, roundVat: false,
   lines: [{ description: "Supplies", amount: "10.00" }],
 });
 await expectStatus(inclusive, 201, "Create VAT-inclusive bill");
 const billToPost = await inclusive.json() as TaxDocument;
 assert.deepEqual(billToPost.totals, { net: "9.52", vat: "0.48", total: "10.00", rate: "5.0000", code: "VAT5", requiresRounding: true });
 const billPosting = `${draftsPath}/${billToPost.id}/post`;
 await expectStatus(await post(billPosting, { version: billToPost.version, ledgerAccountId: expenseAccount.id }), 400, "Require review of rounded VAT");
 const rounded = await request(`${draftsPath}/${billToPost.id}`, {
   method: "PUT",
   body: JSON.stringify({ ...billToPost, roundVat: true }),
 });
 const billPosted = await post(billPosting, { version: rounded.version, ledgerAccountId: expenseAccount.id });
 await expectStatus(billPosted, 200, "Post VAT-inclusive supplier bill");
 const billJournal = (await billPosted.json() as TaxDocument).journalEntryId;
 const documentJournals = await request<Array<{ entry: { id: number }; lines: Array<{ id: number; accountId: number; counterpartyId: number | null; debit: string; credit: string }> }>>("/api/accounting/journals");
 for (const [journalId, code, debit, credit] of [
   [postedInvoices[0].journalEntryId, "2100", "0.00", "5.00"],
   [billJournal, "2110", "0.48", "0.00"],
 ] as const) {
   const journal = documentJournals.find(({ entry }) => entry.id === journalId)!;
   const vatLine = journal.lines.find(({ accountId }) => accountId === accounts.find((account) => account.code === code)!.id)!;
   assert.equal(vatLine.debit, debit);
   assert.equal(vatLine.credit, credit);
 }
 const invoiceControl = documentJournals.find(({ entry }) => entry.id === postedInvoices[0].journalEntryId)!
   .lines.find((line) => line.accountId === accounts.find((account) => account.code === "1100")!.id);
 assert.equal(invoiceControl?.counterpartyId, vatCustomer.id);
 await request(profilesPath + "/" + vatCustomer.id, {
   method: "PUT", body: JSON.stringify({ taxCodeId: null, taxMode: "inclusive", roundVat: false }),
 });
 const refreshedDrafts = await request<Array<TaxDocument & { taxCodeId: number | null }>>(draftsPath);
 assert.equal(refreshedDrafts.find((item) => item.id === taxableInvoice.id)?.taxCodeId, vatCode.id);

 const paymentRoute = "/api/accounting/payments";
 const postedInvoiceId = postedInvoices[0].journalEntryId;
 const cashReport = `/api/accounting/cash-profit-loss?from=${today}&to=${today}`;
 const beforeCash = await request<{ totalRevenue: number }>(cashReport);
 const balancesBeforeCredit = await request<{ balances: Array<{ id: number; journalId: number; remaining: string }> }>(paymentRoute);
 const source = balancesBeforeCredit.balances.find((balance) => balance.journalId === postedInvoiceId)!;
 assert.equal(source.remaining, "105.00");
 const payment = await post(paymentRoute, {
   requestKey: randomUUID(), sourceLineId: source.id, fundsAccountId: cash.id, amount: "30.00", paymentDate: today,
 });
 await expectStatus(payment, 201, "Record a partial receipt before crediting");
 const payId = (await payment.json() as { id: number }).id;
 const afterPending = await request<{ totalRevenue: number }>(cashReport);
 assert.equal(afterPending.totalRevenue, beforeCash.totalRevenue);
 const creditRoute = `${draftsPath}/${taxableInvoice.id}/credits`;
 const creditBody = { date: today, amount: "40.00", reason: "Test customer adjustment", requestKey: randomUUID() };
 await expectStatus(await post(creditRoute, { ...creditBody, amount: "80.00" }), 409, "Reserve pending payments before crediting");
 const approval = await post(`${paymentRoute}/${payId}/approve`);
 await expectStatus(approval, 200, "Approve the partial cash receipt");
 const paymentPosting = (await approval.json() as { postingId: number }).postingId;
 const afterApproval = await request<{ totalRevenue: number }>(cashReport);
 assert.equal(Math.round((afterApproval.totalRevenue - beforeCash.totalRevenue) * 100), 2857);
 const pairedCredits = await Promise.all([post(creditRoute, creditBody), post(creditRoute, creditBody)]);
 assert.deepEqual(pairedCredits.map((response) => response.status).sort(), [200, 201]);
 const credit = await pairedCredits[0].json() as { id: number; journalEntryId: number; vat: string; amount: string };
 assert.equal(credit.vat, "1.90");
 assert.equal(credit.amount, "40.00");
 const afterCredit = await request<typeof balancesBeforeCredit>(paymentRoute);
 assert.equal(afterCredit.balances.find((balance) => balance.id === source.id)?.remaining, "35.00");
 const testAvailability = await request<{ enabled: boolean }>("/api/accounting/einvoice-test");
 if (process.env.CI === "true") assert.equal(testAvailability.enabled, true);
 if (testAvailability.enabled) {
   const path = `/api/accounting/einvoice-test/documents/${taxableInvoice.id}`;
   const before = (await request<unknown[]>("/api/accounting/journals")).length;
   await expectStatus(await post(path, { creditId: credit.id, outcome: "accept", requestKey: randomUUID() }),
     409, "Require original test acceptance before linked credit");
   const rejected = await request<{ status: string }>(path, {
     method: "POST", body: JSON.stringify({ outcome: "reject", requestKey: randomUUID() }),
   });
   assert.equal(rejected.status, "rejected");
   const acceptance = { outcome: "accept", requestKey: randomUUID() };
   const simultaneous = await Promise.all([post(path, acceptance), post(path, acceptance)]);
   assert.deepEqual(simultaneous.map((response) => response.status).sort(), [200, 201]);
   type TestResult = { id: number; reference: string; status: string; payload: {
     number: string; originalInvoiceNumber: string | null; net: string; vat: string; gross: string;
   } };
   const [accepted, retried] = await Promise.all(simultaneous.map((response) => response.json() as Promise<TestResult>));
   assert.equal(accepted.status, "accepted");
   assert.equal(accepted.id, retried.id);
   assert.match(accepted.reference, /^MOCK-/);
   assert.deepEqual([accepted.payload.net, accepted.payload.vat, accepted.payload.gross], ["100.00", "5.00", "105.00"]);
   await expectStatus(await post(path, { ...acceptance, requestKey: randomUUID() }), 409, "Prevent duplicate invoice test acceptance");
   const linked = await request<TestResult>(path, {
     method: "POST", body: JSON.stringify({ creditId: credit.id, outcome: "accept", requestKey: randomUUID() }),
   });
   assert.equal(linked.status, "accepted");
   assert.equal(linked.payload.originalInvoiceNumber, accepted.payload.number);
   assert.deepEqual([linked.payload.net, linked.payload.vat, linked.payload.gross], ["38.10", "1.90", "40.00"]);
   assert.equal((await request<TestResult[]>(path)).length, 3);
   assert.equal((await request<unknown[]>("/api/accounting/journals")).length, before);
 }
 const debt = await post(creditRoute, {
   ...creditBody, amount: "10.00", expenseAccountId: expenseAccount.id, purpose: "write_off", requestKey: randomUUID(),
 });
 await expectStatus(debt, 201, "Write off part of an unpaid balance");
 const badDebt = await debt.json() as { journalEntryId: number; vat: string };
 assert.equal(badDebt.vat, "0.00");
 const afterWriteOff = await request<typeof balancesBeforeCredit>(paymentRoute);
 assert.equal(afterWriteOff.balances.find((item) => item.id === source.id)?.remaining, "25.00");
 await expectStatus(await post(`/api/accounting/journals/${credit.journalEntryId}/reverse`), 409, "Reverse newer balance adjustments first");
 await expectStatus(await post(`/api/accounting/journals/${badDebt.journalEntryId}/reverse`), 201, "Reverse the bad debt expense");
 const cashAfterCredit = await request<{ totalRevenue: number }>(cashReport);
 assert.equal(cashAfterCredit.totalRevenue, afterApproval.totalRevenue);
 const refundRoute = `${paymentRoute}/${payId}/refunds`;
 const refundBody = {
   date: today, amount: "10.00", fundsAccountId: cash.id, reason: "Test partial refund", requestKey: randomUUID(),
 };
 await expectStatus(await post(refundRoute, { ...refundBody, amount: "30.01" }), 409, "Refunds cannot exceed the original payment");
 const refundAttempts = await Promise.all([post(refundRoute, refundBody), post(refundRoute, refundBody)]);
 assert.deepEqual(refundAttempts.map((response) => response.status).sort(), [200, 201]);
 const refundRecord = await refundAttempts[0].json() as { journalEntryId: number };
 const dueAfterRefund = await request<typeof balancesBeforeCredit>(paymentRoute);
 assert.equal(dueAfterRefund.balances.find((balance) => balance.id === source.id)?.remaining, "45.00");
 const cashAfterRefund = await request<{ totalRevenue: number }>(cashReport);
 assert.equal(Math.round((cashAfterRefund.totalRevenue - beforeCash.totalRevenue) * 100), 1905);
 await expectStatus(await post(`/api/accounting/journals/${paymentPosting}/reverse`), 409, "Protect payments with recorded refunds");
 await expectStatus(await post(`/api/accounting/journals/${refundRecord.journalEntryId}/reverse`), 201, "Reverse a refund");
 const cashAfterRefundReversal = await request<{ totalRevenue: number }>(cashReport);
 assert.equal(cashAfterRefundReversal.totalRevenue, afterApproval.totalRevenue);
 await expectStatus(await post(`/api/accounting/journals/${postedInvoiceId}/reverse`), 409, "Require linked receipts and credits to be resolved");
 await expectStatus(await post(`/api/accounting/journals/${paymentPosting}/reverse`), 201, "Reverse the cash receipt");
 const afterReceiptReversal = await request<{ totalRevenue: number }>(cashReport);
 assert.equal(afterReceiptReversal.totalRevenue, beforeCash.totalRevenue);
 await expectStatus(await post(`/api/accounting/journals/${postedInvoiceId}/reverse`), 409, "Require linked credits to be reversed");
 await expectStatus(await post(`/api/accounting/journals/${credit.journalEntryId}/reverse`), 201, "Reverse the credit and restore availability");
 const afterReversal = await request<typeof balancesBeforeCredit>(paymentRoute);
 assert.equal(afterReversal.balances.find((balance) => balance.id === source.id)?.remaining, "105.00");

 const depositLedgerRoute = "/api/accounting/prepaid-ledger";
 const depositReceipt = await request<{ id: number }>(depositLedgerRoute, {
   method: "POST", body: JSON.stringify({ kind: "deposit", reference: "DEPOSIT-TEST-1", customerName: vatCustomer.name,
     counterpartyId: vatCustomer.id, amount: "40.00", date: today, fundsAccountId: cash.id, confirmed: true }),
 });
 const eligibleInvoices = await request<Array<{ id: number }>>(`${depositLedgerRoute}/${depositReceipt.id}/invoices`);
 assert.deepEqual(eligibleInvoices.map((row) => row.id), [taxableInvoice.id]);
 const depositApplication = `${depositLedgerRoute}/${depositReceipt.id}/apply`;
 const applyInput = { invoiceId: taxableInvoice.id, amount: "21.00", date: today, requestKey: randomUUID(), confirmed: true };
 await expectStatus(await post(depositApplication, { ...applyInput, invoiceId: billToPost.id }), 400, "Reject a supplier bill for a customer deposit");
 await expectStatus(await post(depositApplication, { ...applyInput, amount: "40.01" }), 409, "Do not apply more than the deposit");
 const repeatedApplication = await Promise.all([post(depositApplication, applyInput), post(depositApplication, applyInput)]);
 assert.deepEqual(repeatedApplication.map((row) => row.status).sort(), [200, 201]);
 const application = await repeatedApplication[0].json() as { id: number };
 const dueAfterDeposit = await request<typeof balancesBeforeCredit>(paymentRoute);
 assert.equal(dueAfterDeposit.balances.find((row) => row.id === source.id)?.remaining, "84.00");
 const depositReport = await request<{ totalRevenue: number }>(cashReport);
 assert.equal(Math.round((depositReport.totalRevenue - beforeCash.totalRevenue) * 100), 2000);
 const ledgerAfterDeposit = await request<{ balances: Array<{ id: number; remaining: string; journalEntryId: number }> }>(depositLedgerRoute);
 const receivedDeposit = ledgerAfterDeposit.balances.find((row) => row.id === depositReceipt.id)!;
 assert.equal(receivedDeposit.remaining, "19.00");
 const depositHistory = await request<Array<{ id: number; journalEntryId: number }>>(`${depositLedgerRoute}/${depositReceipt.id}/movements`);
 const applicationJournal = depositHistory.find((row) => row.id === application.id)!.journalEntryId;
 await expectStatus(await post(`/api/accounting/journals/${applicationJournal}/reverse`), 201, "Restore deposit and invoice by reversal");
 const ledgerAfterDepositReversal = await request<typeof ledgerAfterDeposit>(depositLedgerRoute);
 assert.equal(ledgerAfterDepositReversal.balances.find((row) => row.id === depositReceipt.id)?.remaining, "40.00");
 const cashAfterDepositReversal = await request<{ totalRevenue: number }>(cashReport);
 assert.equal(cashAfterDepositReversal.totalRevenue, beforeCash.totalRevenue);
 await expectStatus(await post(`/api/accounting/journals/${receivedDeposit.journalEntryId}/reverse`), 201, "Reverse the unallocated test deposit");

 const secondInvoice = await request<TaxDocument>(`${draftsPath}/${invoice.id}/post`, {
   method: "POST", body: JSON.stringify({ version: 2, ledgerAccountId: revenue.id }),
 });
 const splitBalances = await request<typeof balancesBeforeCredit>(paymentRoute);
 const secondSource = splitBalances.balances.find((balance) => balance.journalId === secondInvoice.journalEntryId)!;
 const splitPayload = {
   requestKey: randomUUID(), confirmed: true, paymentDate: today, fundsAccountId: cash.id,
   allocations: [{ sourceLineId: source.id, amount: "21.00" }, { sourceLineId: secondSource.id, amount: "5.00" }],
 };
 const splitPath = "/api/accounting/payment-batches";
 const [splitRecorded, splitRetry] = await Promise.all([post(splitPath, splitPayload), post(splitPath, splitPayload)]);
 assert.deepEqual([splitRecorded.status, splitRetry.status].sort(), [200, 201]);
 const split = await splitRecorded.json() as { id: number };
 type History = Array<{ payment: { id: number; batchId: number; postingId: number | null; status: string } }>;
 const pendingSplit = (await request<{ history: History }>(paymentRoute)).history.filter(({ payment }) => payment.batchId === split.id);
 assert.equal(pendingSplit.length, 2);
 await expectStatus(await post(`${paymentRoute}/${pendingSplit[0].payment.id}/approve`), 409, "Prevent approval of one allocation separately");
 const splitApproved = await post(`${splitPath}/${split.id}/approve`);
 await expectStatus(splitApproved, 200, "Approve split payment atomically");
 const splitJournal = (await splitApproved.json() as { postingId: number }).postingId;
 const journalsWithSplits = await request<typeof documentJournals>("/api/accounting/journals");
 const shared = journalsWithSplits.find(({ entry }) => entry.id === splitJournal)!;
 assert.equal(shared.lines.filter((line) => line.accountId === cash.id).length, 1);
 assert.equal(shared.lines.find((line) => line.accountId === cash.id)?.debit, "26.00");
 assert.equal(shared.lines.length, 3);
 const cashAfterSplit = await request<{ totalRevenue: number }>(cashReport);
 assert.equal(Math.round((cashAfterSplit.totalRevenue - beforeCash.totalRevenue) * 100), 2500);
 await expectStatus(await post(`/api/accounting/journals/${splitJournal}/reverse`), 201, "Reverse the split as one payment");
 const reversedSplit = (await request<{ history: History }>(paymentRoute)).history.filter(({ payment }) => payment.batchId === split.id);
 assert.ok(reversedSplit.every(({ payment }) => payment.status === "reversed"));
 await expectStatus(await post(`/api/accounting/journals/${secondInvoice.journalEntryId}/reverse`), 201, "Reverse the second test invoice");

 // Restore the ledger amounts expected by later regression checks.
 for (const id of [postedInvoices[0].journalEntryId, billJournal]) {
   await expectStatus(await post(`/api/accounting/journals/${id}/reverse`, { entryDate: today }), 201, "Reverse a posted document");
 }

 const precision = await fetch(`${base}/api/accounting/journals`, {
   method: "POST",
   headers: { "Content-Type": "application/json", cookie },
   body: JSON.stringify({
     entryDate: today,
     description: "Invalid sub-cent journal",
     lines: [
       { accountId: cash.id, debit: "0.005" },
       { accountId: cash.id, debit: "0.005" },
       { accountId: revenue.id, credit: "0.01" },
     ],
   }),
 });
 if (precision.status !== 400) throw new Error("Manual journals must reject sub-cent line amounts");
 await request("/api/accounting/journals", {
   method: "POST",
   body: JSON.stringify({
     entryDate: today,
     description: "Exact decimal journal",
     lines: [
       { accountId: cash.id, debit: "0.10" },
       { accountId: cash.id, debit: "0.20" },
       { accountId: revenue.id, credit: "0.30" },
     ],
   }),
 });
 const journal=await request<any>("/api/accounting/journals",{method:"POST",body:JSON.stringify({entryDate:today,description:"Stage 3 smoke journal",source:"stage3-smoke",lines:[{accountId:cash.id,debit:100,credit:0},{accountId:revenue.id,debit:0,credit:100}]})});
 const journals=await request<any[]>("/api/accounting/journals?status=posted");
 if(!journals.some((j:any)=>j.entry.id===journal.id))throw new Error("Posted journal not visible");
 const tb=await request<any>("/api/accounting/trial-balance");
 if(Math.abs(tb.totalDebit-tb.totalCredit)>0.005)throw new Error("Trial balance does not balance");
 const pl=await request<any>("/api/accounting/profit-loss");
 if(typeof pl.netProfit!=="number")throw new Error("P&L unavailable");
 const expense = accounts.find((a: any) => a.code === "6000");
 const historicalDate = "2000-01-02";
 const historical = await request<{ id: number }>("/api/accounting/journals", {
   method: "POST",
   body: JSON.stringify({
     entryDate: historicalDate,
     description: "Stage 3 historical revenue",
     lines: [{ accountId: cash.id, debit: 100 }, { accountId: revenue.id, credit: 100 }],
   }),
 });
 await request("/api/accounting/journals", {
   method: "POST",
   body: JSON.stringify({
     entryDate: historicalDate,
     description: "Stage 3 historical expense",
     lines: [{ accountId: expense.id, debit: 30 }, { accountId: cash.id, credit: 30 }],
   }),
 });
 const reversalPath = `${base}/api/accounting/journals/${historical.id}/reverse`;
 const reversals = await Promise.all([
   fetch(reversalPath, { method: "POST", headers: { cookie } }),
   fetch(reversalPath, { method: "POST", headers: { cookie } }),
 ]);
 if (reversals.map((response) => response.status).sort().join(",") !== "201,409") {
   throw new Error("A journal must have exactly one successful reversal");
 }

 const range = `from=${historicalDate}&to=${historicalDate}`;
 const historicalProfit = await request<{ netProfit: number }>(`/api/accounting/profit-loss?${range}`);
 if (historicalProfit.netProfit !== 70) throw new Error("Historical profit must subtract expenses and retain the original posting");
 const historicalBalance = await request<Array<{ code: string; balance: number }>>(`/api/accounting/balance-sheet?to=${historicalDate}`);
 if (historicalBalance.find((account) => account.code === "1000")?.balance !== 70) {
   throw new Error("The balance sheet must reflect the journal before its reversal date");
 }
 const emptyRange = await request<{ accounts: unknown[]; totalDebit: number; totalCredit: number }>(
   "/api/accounting/trial-balance?from=1999-01-01&to=1999-01-01",
 );
 if (emptyRange.accounts.length !== accounts.length || emptyRange.totalDebit !== 0 || emptyRange.totalCredit !== 0) {
   throw new Error("The trial balance must include all accounts and apply the date range to every journal line");
 }
 const completeRange = await request<{ netProfit: number }>(`/api/accounting/profit-loss?from=${historicalDate}&to=${today}`);
 const currentRange = await request<{ netProfit: number }>(`/api/accounting/profit-loss?from=${today}&to=${today}`);
 if (Math.abs(completeRange.netProfit - currentRange.netProfit - 70) > 0.005) {
   throw new Error("Periods must reconcile across reversal dates");
 }
 const product = await request<{ id: number }>("/api/products", {
   method: "POST",
   body: JSON.stringify({ name: "Stage 3 close fixture", price: 20, stockQuantity: 3 }),
 });
 const expenseFixture = await request<{ id: number }>("/api/expenses", {
   method: "POST",
   body: JSON.stringify({ date: today, amount: 17, description: "Stage 3 source expense" }),
 });
 const expensePosting = await request<{ journalEntryId: number }>(`/api/accounting/post-expense/${expenseFixture.id}`, { method: "POST" });
 await request(`/api/accounting/journals/${expensePosting.journalEntryId}/reverse`, { method: "POST" });

 const managerLogin = await fetch(base + "/api/auth/login", {
   method: "POST", headers: { "Content-Type": "application/json" },
   body: JSON.stringify({ email: managerEmail, password }),
 });
 await expectStatus(managerLogin, 200, "Payment manager login");
 const managerCookie = managerLogin.headers.get("set-cookie")?.split(";")[0];
 if (!managerCookie) throw new Error("Payment manager session missing");
 const pendingAtClose = await smokeAccountingPayments(base, cookie, managerCookie, managerRow.rows[0].id, today, accounts);

 const banking = "/api/accounting/bank-transactions";
 const bankLedger = accounts.find((account) => account.code === "1020");
 const bankResult = await post("/api/accounting/bank-accounts", { name: "Dummy bank", accountId: bankLedger.id });
 await expectStatus(bankResult, 201, "Configure dummy bank");
 const bankAccountId = (await bankResult.json() as { id: number }).id;
 const bankJournal = await post("/api/accounting/journals", {
   description: "Dummy paid into bank",
   entryDate: today,
   lines: [{ accountId: bankLedger.id, debit: "74.31" }, { accountId: revenue.id, credit: "74.31" }],
 });
 await expectStatus(bankJournal, 201, "Post dummy bank ledger entry");
 const bankJournalId = (await bankJournal.json() as { id: number }).id;
 async function deposit(amount: string) {
   const response = await post(banking, { bankAccountId, transactionDate: today, description: "Dummy deposit", amount });
   await expectStatus(response, 201, "Record dummy bank deposit");
   return (await response.json() as { id: number }).id;
 }
 const exact = await deposit("74.31");
 const bankDifference = await deposit("74.30");
 const matches = await request<Array<{ id: number; journalId: number }>>(`${banking}/${exact}/matches`);
 assert.equal(matches.length, 1);
 assert.equal(matches[0].journalId, bankJournalId);
 const journalLineId = matches[0].id;
 assert.equal((await request<unknown[]>(`${banking}/${bankDifference}/matches`)).length, 0);
 await expectStatus(await post(`${banking}/${bankDifference}/reconcile`, { journalLineId }), 409, "Reject mismatched amount");
 const journalCountBeforeMatching = (await request<unknown[]>("/api/accounting/journals")).length;
 await expectStatus(await post(`${banking}/${exact}/reconcile`, { journalLineId }), 200, "Manual confirmation");
 await expectStatus(await post(`${banking}/${exact}/reconcile`, { journalLineId }), 200, "Repeat confirmation");
 const duplicate = await deposit("74.31");
 await expectStatus(await post(`${banking}/${duplicate}/reconcile`, { journalLineId }), 409, "Reject reuse of a matched journal line");
 await expectStatus(await post(`/api/accounting/journals/${bankJournalId}/reverse`), 409, "Require unmatching before reversal");
 assert.equal((await request<unknown[]>("/api/accounting/journals")).length, journalCountBeforeMatching);
 await expectStatus(await post(`${banking}/${exact}/unmatch`), 200, "Remove a confirmed bank match");
 await expectStatus(await post(`/api/accounting/journals/${bankJournalId}/reverse`), 201, "Reverse after unmatching");
 assert.equal((await request<unknown[]>(`${banking}/${duplicate}/matches`)).length, 0);

 const bankWithdrawalJournal = await post("/api/accounting/journals", {
   description: "Dummy payout from bank", entryDate: today,
   lines: [{ accountId: expenseAccount.id, debit: "74.31" }, { accountId: bankLedger.id, credit: "74.31" }],
 });
 await expectStatus(bankWithdrawalJournal, 201, "Post dummy withdrawal ledger entry");
 const withdrawalJournalId = (await bankWithdrawalJournal.json() as { id: number }).id;
 const withdrawal = await post(banking, {
   bankAccountId, transactionDate: today, amount: "74.31", description: "Dummy withdrawal", direction: "withdrawal",
 });
 await expectStatus(withdrawal, 201, "Record dummy withdrawal");
 const withdrawalEntry = await withdrawal.json() as { id: number; amount: string };
 assert.equal(withdrawalEntry.amount, "-74.31");
 const withdrawals = await request<Array<{ id: number; journalId: number }>>(`${banking}/${withdrawalEntry.id}/matches`);
 assert.equal(withdrawals.length, 1);
 assert.equal(withdrawals[0].journalId, withdrawalJournalId);
 await expectStatus(await post(`${banking}/${duplicate}/reconcile`, { journalLineId: withdrawals[0].id }), 409, "Reject a withdrawal line for a deposit");
 await expectStatus(await post(`${banking}/${withdrawalEntry.id}/reconcile`, { journalLineId: withdrawals[0].id }), 200, "Match a withdrawal manually");

 const cardReportPath = `/api/accounting/cash-profit-loss?from=${today}&to=${today}`;
 const cardReportBefore = await request<{ totalRevenue: number; totalExpenses: number }>(cardReportPath);
 const cardSaleJournals: number[] = [];
 const cardSaleIds: number[] = [];
 for (let count = 0; count < 2; count++) {
   const sale = await request<{ id: number }>("/api/sales", {
     method: "POST", body: JSON.stringify({
       staffId: login.user.id, paymentMethod: "card",
       items: [{ type: "product", referenceId: product.id, name: "Stage 3 close fixture", quantity: 1, unitPrice: 20 }],
     }),
   });
   const posting = await request<{ journalEntryId: number }>(`/api/accounting/post-sale/${sale.id}`, { method: "POST" });
   cardSaleJournals.push(posting.journalEntryId);
   cardSaleIds.push(sale.id);
 }
 const cardPendingReport = await request<typeof cardReportBefore>(cardReportPath);
 assert.equal(cardPendingReport.totalRevenue, cardReportBefore.totalRevenue);
 const payoutDeposit = await deposit("38.00");
 const payoutPath = `${banking}/${payoutDeposit}/card-settlement`;
 const candidates = await request<{ receipts: Array<{ id: number; amount: string; description: string }> }>(payoutPath);
 const recentJournals = await request<typeof documentJournals>("/api/accounting/journals");
 const clearingAccount = accounts.find((account) => account.code === "1010")!;
 const cardLines = cardSaleJournals.map((id) => recentJournals.find(({ entry }) => entry.id === id)!.lines
   .find((line) => line.accountId === clearingAccount.id));
 const receiptIds = cardLines.map((line) => line!.id);
 assert.ok(receiptIds.every((id) => candidates.receipts.some((row) => row.id === id)));
 const statement = `receipt_id,amount\n${receiptIds.map((id) => `${id},20.00`).join("\n")}`;
 const previewPath = `${payoutPath}/preview`;
 const preview = await request<{ exact: boolean; receipts: Array<{ id: number }>; gross: string; deposit: string; issues: unknown[] }>(previewPath, {
   method: "POST", body: JSON.stringify({ statement, feeAmount: "2.00" }),
 });
 assert.equal(preview.exact, true);
 assert.equal(preview.gross, "40.00");
 assert.equal(preview.deposit, "38.00");
 assert.deepEqual(preview.receipts.map((row) => row.id), receiptIds);
 const duplicatePreview = await request<typeof preview>(previewPath, {
   method: "POST", body: JSON.stringify({ statement: `${statement}\n${receiptIds[0]},20.00`, feeAmount: "2.00" }),
 });
 assert.equal(duplicatePreview.exact, false);
 assert.equal(duplicatePreview.issues.length, 1);
 const mismatchPreview = await request<typeof preview>(previewPath, {
   method: "POST", body: JSON.stringify({ statement: statement.replace("20.00", "19.99"), feeAmount: "2.00" }),
 });
 assert.equal(mismatchPreview.exact, false);
 assert.equal(mismatchPreview.issues.length, 1);
 const afterReadOnlyPreview = await request<{ postingId: number | null }>(payoutPath);
 assert.equal(afterReadOnlyPreview.postingId, null);
 const payoutPayload = { receiptIds, confirmed: true, feeAmount: "2.00", feeAccountId: expenseAccount.id };
 await expectStatus(await post(payoutPath, { ...payoutPayload, feeAmount: "1.99" }), 409, "Require an exact net payout");
 const payout = await post(payoutPath, payoutPayload);
 await expectStatus(payout, 201, "Confirm and match a card payout");
 const postedPayout = await payout.json() as { journalId: number; deposit: { reconciliationStatus: string } };
 assert.equal(postedPayout.deposit.reconciliationStatus, "reconciled");
 const cardAfterPayout = await request<typeof cardReportBefore>(cardReportPath);
 assert.equal(Math.round((cardAfterPayout.totalRevenue - cardReportBefore.totalRevenue) * 100), 4000);
 assert.equal(Math.round((cardAfterPayout.totalExpenses - cardReportBefore.totalExpenses) * 100), 200);
 const secondPayoutDeposit = await deposit("38.00");
 await expectStatus(await post(`${banking}/${secondPayoutDeposit}/card-settlement`, payoutPayload), 409, "Protect against using the same card receipts twice");
 await expectStatus(await post(`/api/accounting/journals/${cardSaleJournals[0]}/reverse`), 409, "Protect a settled card receipt");
 await expectStatus(await post(`/api/accounting/journals/${postedPayout.journalId}/reverse`), 409, "Protect matched payouts");
 await expectStatus(await post(`${banking}/${payoutDeposit}/unmatch`), 200, "Remove match before reversing the payout");
 await expectStatus(await post(`/api/accounting/journals/${postedPayout.journalId}/reverse`), 201, "Reverse an unmatched payout");
 const payoutReversedReport = await request<typeof cardReportBefore>(cardReportPath);
 assert.deepEqual([payoutReversedReport.totalRevenue, payoutReversedReport.totalExpenses], [cardReportBefore.totalRevenue, cardReportBefore.totalExpenses]);
 await expectStatus(await post(`${banking}/${secondPayoutDeposit}/card-settlement`, payoutPayload), 201, "Reversed payout releases original receipts");

 const periodInput = { name: `Stage 3 close ${Date.now()}`, startDate: today, endDate: today };
 await expectStatus(await post("/api/accounting/periods", { ...periodInput, startDate: "2000-02-30" }), 400, "Invalid period date");
 const period = await request<{ id: number }>("/api/accounting/periods", { method: "POST", body: JSON.stringify(periodInput) });
 await expectStatus(await post("/api/accounting/periods", periodInput), 409, "Duplicate period name");
 const closePath = `/api/accounting/periods/${period.id}/close`;
 const [first, second] = await Promise.all([post(closePath), post(closePath)]);
 if ([first.status, second.status].sort().join(",") !== "200,409") {
   throw new Error("A period must be closed successfully only once");
 }
 const closed = await (first.ok ? first : second).json() as { status: string; closedAt: string | null };
 if (closed.status !== "closed" || !closed.closedAt) throw new Error("Accounting period did not close");

 await expectStatus(await post(`/api/accounting/payments/${pendingAtClose}/approve`), 409, "Closed period payment approval");
 await expectStatus(await post(`/api/accounting/payments/${pendingAtClose}/cancel`), 200, "Cancel payment from a closed period");

 const journalInput = {
   entryDate: today,
   description: "Stage 3 closed journal",
   lines: [{ accountId: cash.id, debit: 10 }, { accountId: revenue.id, credit: 10 }],
 };
 const before = await request<{ id: number; stockQuantity: number }>(`/api/products/${product.id}`);
 const expenseCount = (await request<{ expenses: unknown[] }>("/api/expenses")).expenses.length;
 const blocked = await Promise.all([
   post("/api/accounting/journals", journalInput),
   post(`/api/accounting/journals/${journal.id}/reverse`),
   post("/api/expenses", { date: today, amount: 1, description: "Stage 3 rejected expense" }),
   post("/api/sales", {
     staffId: login.user.id,
     paymentMethod: "cash",
     items: [{ type: "product", referenceId: product.id, name: "Stage 3 close fixture", quantity: 1, unitPrice: 20 }],
   }),
 ]);
 for (const [index, response] of blocked.entries()) {
   await expectStatus(response, 409, ["Manual journal", "Reversal", "Expense", "POS sale"][index]);
   if ((await response.json() as { error?: string }).error !== "Accounting period is closed") {
     throw new Error("The posting path did not return the period lock error");
   }
 }
 const after = await request<{ stockQuantity: number }>(`/api/products/${product.id}`);
 if (after.stockQuantity !== before.stockQuantity) throw new Error("Closing a period must prevent POS stock changes");
 if ((await request<{ expenses: unknown[] }>("/api/expenses")).expenses.length !== expenseCount) throw new Error("Rejected expense was saved");
 const retry = await request<{ journalEntryId: number }>(`/api/accounting/post-expense/${expenseFixture.id}`, { method: "POST" });
 if (retry.journalEntryId !== expensePosting.journalEntryId) throw new Error("An expense retry must return its original posting, even after reversal and close");

 const reopenPath = `/api/accounting/periods/${period.id}/reopen`;
 await expectStatus(await fetch(base + reopenPath, {
   method: "POST", headers: { "Content-Type": "application/json", cookie: managerCookie }, body: JSON.stringify({ reason: "Adjust test period" }),
 }), 403, "Manager cannot reopen a period without administrator access");
 await expectStatus(await post(reopenPath, { reason: " " }), 400, "Require a reopening reason");
 await expectStatus(await post(reopenPath, { reason: "Approve test adjustment" }), 200, "Reopen closed period");
 await expectStatus(await post("/api/accounting/journals", journalInput), 201, "Post to reopened period");
 await expectStatus(await post(closePath), 200, "Close previously reopened period");

 const auditDate = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Dubai" }).format(new Date());
 const auditPath = `/api/accounting/audit?from=${auditDate}&to=${auditDate}`;
 await expectStatus(await fetch(base + auditPath, { headers: { cookie: managerCookie } }), 403, "Limit accounting audit access to administrators");
 const auditHistory = await request<{ events: Array<{ id: number; action: string; entityId: number; reason: string; actorId: number; afterData?: string }> }>(auditPath);
 const reopenLog = auditHistory.events.find((entry) => entry.action === "reopen" && entry.entityId === period.id);
 assert.equal(reopenLog?.reason, "Approve test adjustment");
 assert.equal(reopenLog?.actorId, login.user.id);
 assert.equal(reopenLog?.afterData, undefined);
 const olderAudit = await request<typeof auditHistory>(`${auditPath}&before=${reopenLog.id}`);
 assert.ok(olderAudit.events.every((entry) => entry.id < reopenLog.id));
 await expectStatus(await fetch(base + "/api/accounting/audit?from=2026-02-30&to=2026-03-01", { headers: { cookie } }), 400, "Reject invalid audit date");
 const openingPath = "/api/accounting/opening-balances/post";
 const openingDate = "1995-01-01";
 const openingInput = {
   requestKey: randomUUID(), entryDate: openingDate, confirmed: true,
   csv: 'account_code,debit,credit,detail\n1000,100,,\n1100,10,,Customer A invoice 123\n1100,15,,Customer B invoice 456\n2000,,25,"Vendor A, bill 321"\n3000,,100,',
 };
 await expectStatus(await fetch(base + openingPath, {
   method: "POST", headers: { "Content-Type": "application/json", cookie: managerCookie }, body: JSON.stringify(openingInput),
 }), 403, "Restrict opening balances to administrators");
 await expectStatus(await post(openingPath, { ...openingInput, confirmed: false }), 400, "Require cutover confirmation");
 const undetailed = { ...openingInput, csv: "account_code,debit,credit\n1100,25,\n3000,,25" };
 await expectStatus(await post(openingPath, undetailed), 400, "Require a separate detail for opening invoices");
 await expectStatus(await post(openingPath, { ...openingInput, entryDate: today }), 409, "Protect closed periods from opening balance postings");
 const later = new Date(Date.now() + 2 * 86_400_000).toISOString().slice(0, 10);
 await expectStatus(await post(openingPath, { ...openingInput, entryDate: later }), 409, "Reject opening balances overlapping existing history");

 const openingAttempts = await Promise.all([post(openingPath, openingInput), post(openingPath, openingInput)]);
 assert.deepEqual(openingAttempts.map((response) => response.status).sort(), [200, 201]);
 const [postedOpening, replayOpening] = await Promise.all(openingAttempts.map((response) => response.json() as Promise<{ id: number }>));
 assert.equal(postedOpening.id, replayOpening.id);
 await expectStatus(await post(openingPath, { ...openingInput, requestKey: randomUUID() }), 409, "Reject another opening journal");
 const openingJournals = await request<Array<{ entry: { id: number }; lines: Array<{ description: string }> }>>(`/api/accounting/journals?from=${openingDate}&to=${openingDate}`);
 assert.deepEqual(openingJournals.map(({ entry }) => entry.id), [postedOpening.id]);
 assert.ok(openingJournals[0].lines.some((line) => line.description === "Customer B invoice 456"));
 assert.ok(openingJournals[0].lines.some((line) => line.description === "Vendor A, bill 321"));
 const openedBalances = await request<{ balances: Array<{ journalId: number; remaining: string }> }>("/api/accounting/payments");
 const balances = openedBalances.balances.filter((balance) => balance.journalId === postedOpening.id);
 assert.deepEqual(balances.map((balance) => balance.remaining).sort(), ["10.00", "15.00", "25.00"]);

 const permissionRoute = `/api/accounting/access/staff/${managerRow.rows[0].id}`;
 const permissionBody = { capability: "view_audit", allowed: true };
 const managerRequest = (path: string, options?: RequestInit) => fetch(base + path, {
   ...options, headers: { "Content-Type": "application/json", cookie: managerCookie },
 });
 await expectStatus(await managerRequest(permissionRoute, { method: "PUT", body: JSON.stringify(permissionBody) }), 403, "Managers cannot grant accounting access");
 await request(permissionRoute, { method: "PUT", body: JSON.stringify(permissionBody) });
 await expectStatus(await managerRequest(auditPath), 200, "Grant audit access to a named manager");
 await expectStatus(await managerRequest(`/api/accounting/periods/${period.id}/reopen`, {
   method: "POST", body: JSON.stringify({ reason: "Permission test" }),
 }), 403, "Audit access does not grant period access");
 await request(permissionRoute, { method: "PUT", body: JSON.stringify({ ...permissionBody, allowed: false }) });
 await expectStatus(await managerRequest(auditPath), 403, "Revoke the manager's audit access");

 await expectStatus(await post(reopenPath, { reason: "Run isolated staff payout tests" }), 200, "Reopen period for staff payout tests");
 const expiryClient = await request<{ id: number }>("/api/clients", {
   method: "POST", body: JSON.stringify({ name: "Stage 3 expiry fixture", phone: "0500000033" }),
 });
 const type = await request<{ id: number }>("/api/gift-card-types", {
   method: "POST", body: JSON.stringify({ name: "Stage 3 gift card", purchaseAmount: 100, creditAmount: 120, validityDays: 30 }),
 });
 const gift = await request<{ id: number; expiryDate: string }>("/api/gift-cards", {
   method: "POST", body: JSON.stringify({ clientId: expiryClient.id, typeId: type.id, paymentMethod: "cash" }),
 });
 const plan = await request<{ id: number }>("/api/membership-plans", {
   method: "POST", body: JSON.stringify({ name: "Stage 3 membership", price: 90, validityDays: 30 }),
 });
 const membership = await request<{ id: number; expiryDate: string }>("/api/client-memberships", {
   method: "POST", body: JSON.stringify({ clientId: expiryClient.id, planId: plan.id, startDate: today, paymentMethod: "cash" }),
 });
 const nextExpiry = new Date(Date.now() + 45 * 86_400_000).toISOString().slice(0, 10);
 const grantExpiry = { capability: "extend_prepaid", allowed: true };
 for (const [kind, record] of [["gift_card", gift], ["membership", membership]] as const) {
   const path = `/api/accounting/prepaid/${kind}/${record.id}/extend`;
   const payload = { previousExpiryDate: record.expiryDate, expiryDate: nextExpiry, reason: "Customer accommodation" };
   await expectStatus(await managerRequest(path, { method: "POST", body: JSON.stringify(payload) }), 403, "Require prepaid expiry permission");
   await request(permissionRoute, { method: "PUT", body: JSON.stringify(grantExpiry) });
   await expectStatus(await post(path, { ...payload, expiryDate: record.expiryDate }), 400, "Require later expiry");
   await expectStatus(await managerRequest(path, { method: "POST", body: JSON.stringify(payload) }), 200, "Extend an eligible prepaid record");
   await expectStatus(await post(path, payload), 409, "Reject stale expiry changes");
   await request(permissionRoute, { method: "PUT", body: JSON.stringify({ ...grantExpiry, allowed: false }) });
 }
 const unchanged = await request<Array<{ id: number; remainingBalance: number; expiryDate: string }>>("/api/gift-cards");
 assert.equal(unchanged.find((card) => card.id === gift.id)?.remainingBalance, 120);
 assert.equal(unchanged.find((card) => card.id === gift.id)?.expiryDate, nextExpiry);
 const extendedMemberships = await request<Array<{ id: number; expiryDate: string }>>("/api/memberships/sales");
 assert.equal(extendedMemberships.find((item) => item.id === membership.id)?.expiryDate, nextExpiry);

 const staffRoute = "/api/accounting/staff-payables";
 await expectStatus(await managerRequest(staffRoute), 403, "Restrict staff payable access");
 const recordedTip = await request<{ id: number }>("/api/tips", {
   method: "POST", body: JSON.stringify({ saleId: cardSaleIds[0], staffId: login.user.id, amount: 15 }),
 });
 const basePayable = {
   staffId: login.user.id, periodFrom: auditDate, periodTo: auditDate, date: auditDate,
   memo: "Approved test figures", confirmed: true,
 };
 const tipInput = { ...basePayable, kind: "tip", tipId: recordedTip.id, fundsAccountId: cash.id, requestKey: randomUUID() };
 const commissionInput = { ...basePayable, kind: "commission", amount: "20.00", requestKey: randomUUID() };
 const tipPayable = await request<{ id: number }>(staffRoute, { method: "POST", body: JSON.stringify(tipInput) });
 await expectStatus(await post(staffRoute, { ...tipInput, requestKey: randomUUID() }), 409, "Prevent recording the same tip twice");
 const commissionPayable = await request<{ id: number }>(staffRoute, { method: "POST", body: JSON.stringify(commissionInput) });
 await expectStatus(await post(staffRoute, { ...commissionInput, requestKey: randomUUID() }), 409, "Prevent overlapping commission periods");
 const staffRates = `/api/accounting/cash-profit-loss?from=${auditDate}&to=${auditDate}`;
 const expenseBeforePayout = await request<{ totalExpenses: number }>(staffRates);
 const payoutBase = { staffId: login.user.id, date: auditDate, fundsAccountId: cash.id, reference: "Test payment", confirmed: true };
 const tipPayout = { ...payoutBase, payableIds: [tipPayable.id], salary: "0.00", requestKey: randomUUID() };
 await expectStatus(await post(`${staffRoute}/payout`, tipPayout), 201, "Pay a tip separately from salary");
 await expectStatus(await post(`${staffRoute}/payout`, { ...tipPayout, requestKey: randomUUID() }), 409, "Prevent paying the same tip again");
 const salaryPayout = { ...payoutBase, payableIds: [commissionPayable.id], salary: "500.00", requestKey: randomUUID() };
 const combined = await Promise.all([post(`${staffRoute}/payout`, salaryPayout), post(`${staffRoute}/payout`, salaryPayout)]);
 assert.deepEqual(combined.map((row) => row.status).sort(), [200, 201]);
 const postedSalary = await combined[0].json() as { id: number };
 const staffState = await request<{ history: Array<{ id: number; journalEntryId: number; wagePaymentId: number | null }> }>(staffRoute);
 const payoutRecord = staffState.history.find((row) => row.id === postedSalary.id)!;
 assert.ok(payoutRecord.wagePaymentId);
 const expenseAfter = await request<{ totalExpenses: number }>(staffRates);
 assert.equal(Math.round((expenseAfter.totalExpenses - expenseBeforePayout.totalExpenses) * 100), 52000);
 const legacySalary = { amount: "500.00", periodFrom: auditDate, periodTo: auditDate, paymentDate: auditDate };
 await expectStatus(await post(`/api/staff/${login.user.id}/wage-payments`, legacySalary), 409, "Protect salary paid through the accounting workflow");
 await expectStatus(await post(`/api/accounting/journals/${payoutRecord.journalEntryId}/reverse`), 201, "Reverse a combined staff payout");
 const expenseAfterStaffReversal = await request<{ totalExpenses: number }>(staffRates);
 assert.equal(expenseAfterStaffReversal.totalExpenses, expenseBeforePayout.totalExpenses);

 const prepaidRoute = "/api/accounting/prepaid-ledger";
 const dateBefore = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString().slice(0, 10);
 const prepaidInput = {
   kind: "package", reference: "test-package-31", customerName: "Test prepaid customer", amount: "100.00",
   date: dateBefore(7), expiryDate: dateBefore(1), fundsAccountId: cash.id, confirmed: true,
 };
 const duplicateReceipt = await Promise.all([post(prepaidRoute, prepaidInput), post(prepaidRoute, prepaidInput)]);
 assert.deepEqual(duplicateReceipt.map((item) => item.status).sort(), [200, 201]);
 const receipt = await duplicateReceipt[0].json() as { id: number };
 await expectStatus(await post(prepaidRoute, { ...prepaidInput, amount: "110.00" }), 409, "Protect unique prepaid references");
 const movementPath = `${prepaidRoute}/${receipt.id}/movements`;
 const usageInput = {
   date: dateBefore(2), amount: "40.00", movement: "use", accountId: revenue.id,
   reason: "Test service provided", confirmed: true, requestKey: randomUUID(),
 };
 await expectStatus(await post(movementPath, { ...usageInput, date: auditDate }), 409, "Prevent use after expiry");
 await expectStatus(await post(movementPath, usageInput), 201, "Recognize part of the prepaid service");
 await expectStatus(await post(movementPath, {
   ...usageInput, movement: "refund", date: auditDate, amount: "25.00", accountId: cash.id, requestKey: randomUUID(),
 }), 201, "Record a partial prepaid refund");
 await expectStatus(await post(movementPath, {
   ...usageInput, movement: "expiry", date: auditDate, amount: "36.00", requestKey: randomUUID(),
 }), 409, "Prevent reducing the prepaid liability below zero");
 await expectStatus(await post(movementPath, {
   ...usageInput, movement: "expiry", date: auditDate, amount: "35.00", requestKey: randomUUID(),
 }), 201, "Record expiry of the remaining prepaid amount");
 const prepaidStatus = await request<{ balances: Array<{ id: number; remaining: string; journalEntryId: number }> }>(prepaidRoute);
 const prepaidBalance = prepaidStatus.balances.find((item) => item.id === receipt.id)!;
 assert.equal(prepaidBalance.remaining, "0.00");
 await expectStatus(await post(`/api/accounting/journals/${prepaidBalance.journalEntryId}/reverse`), 409, "Protect prepaid receipt with activity");
 const movements = await request<Array<{ movement: string; journalEntryId: number }>>(movementPath);
 const expired = movements.find((row) => row.movement === "expiry")!;
 await expectStatus(await post(`/api/accounting/journals/${expired.journalEntryId}/reverse`), 201, "Reverse an expiry");
 const prepaidRestored = await request<typeof prepaidStatus>(prepaidRoute);
 assert.equal(prepaidRestored.balances.find((item) => item.id === receipt.id)?.remaining, "35.00");

 const stockPath = `/api/products/${product.id}/internal-stock`;
 await expectStatus(await managerRequest(stockPath), 403, "Restrict internal stock history");
 const initialStock = await request<{ product: { stockQuantity: number } }>(stockPath);
 const received = { date: auditDate, reason: "receive", quantity: 10, note: "Test supplier delivery", requestKey: randomUUID() };
 const receipts = await Promise.all([post(stockPath, received), post(stockPath, received)]);
 assert.deepEqual(receipts.map((item) => item.status).sort(), [200, 201]);
 await expectStatus(await post(stockPath, { ...received, quantity: 11 }), 409, "Reject a changed stock retry");
 await expectStatus(await post(stockPath, {
   ...received, reason: "service_use", quantity: 2, note: "Used in a test service", requestKey: randomUUID(),
 }), 201, "Record internal service consumption");
 await expectStatus(await post(stockPath, {
   ...received, reason: "damage", quantity: initialStock.product.stockQuantity + 10, requestKey: randomUUID(),
 }), 409, "Reject a write-down greater than available stock");
 const stockHistory = await request<{ product: { stockQuantity: number }; movements: Array<{ reason: string; before: number; after: number }> }>(stockPath);
 assert.equal(stockHistory.product.stockQuantity, initialStock.product.stockQuantity + 8);
 assert.equal(stockHistory.movements.filter((move) => move.reason === "receive").length, 1);
 assert.equal(stockHistory.movements.find((move) => move.reason === "service_use")!.after, stockHistory.product.stockQuantity);
 assert.ok(stockHistory.movements.some((move) => move.reason === "sale"));
 await expectStatus(await post(stockPath, {
   ...received, reason: "stocktake", quantity: 0, note: "Test zero count", requestKey: randomUUID(),
 }), 201, "Record a zero physical count");
 const zeroStock = await request<typeof stockHistory>(stockPath);
 assert.equal(zeroStock.product.stockQuantity, 0);

 const legacyAccess = await managerRequest("/api/accounting/access");
 await expectStatus(legacyAccess, 200, "List existing manager permissions");
 const existingManagerAccess = await legacyAccess.json() as { capabilities: string[] };
 assert.ok(existingManagerAccess.capabilities.includes("close_periods"));
 await request(permissionRoute, { method: "PUT", body: JSON.stringify({ capability: "close_periods", allowed: false }) });
 await expectStatus(await managerRequest(closePath, { method: "POST" }), 403, "Administrator can revoke period closing");
 await request(permissionRoute, { method: "PUT", body: JSON.stringify({ capability: "close_periods", allowed: true }) });
 const restoredManagerAccess = await managerRequest("/api/accounting/access");
 assert.ok((await restoredManagerAccess.json() as { capabilities: string[] }).capabilities.includes("close_periods"));

 const automationService = await request<{ id: number }>("/api/services", {
   method: "POST", body: JSON.stringify({ name: "Test prepaid service", price: 100, duration: 30 }),
 });
 const autoPackage = await request<{ id: number }>("/api/packages", {
   method: "POST", body: JSON.stringify({ name: "Test prepaid package", price: 98, validityDays: 30,
     services: [{ serviceId: automationService.id, quantity: 3 }] }),
 });
 const bought = await request<{ id: number }>("/api/client-packages", {
   method: "POST", body: JSON.stringify({ packageId: autoPackage.id, clientId: expiryClient.id }),
 });
 const autoRef = `SALON-PACKAGE-${bought.id}`;
 const balancesAfterPurchase = await request<{ balances: Array<{ id: number; reference: string; remaining: string }> }>(prepaidRoute);
 const purchase = balancesAfterPurchase.balances.find((row) => row.reference === autoRef)!;
 assert.equal(purchase.remaining, "98.00");
 const usePath = `/api/client-packages/${bought.id}/use`;
 await expectStatus(await post(usePath, { serviceId: automationService.id }), 200, "Recognize package use from the salon endpoint");
 const afterUse = await request<typeof balancesAfterPurchase>(prepaidRoute);
 assert.equal(afterUse.balances.find((row) => row.id === purchase.id)?.remaining, "65.34");
 await expectStatus(await post(usePath, { serviceId: automationService.id }), 200, "Record a second package service");
 const packageMovements = await request<Array<{ journalEntryId: number; movement: string }>>(`${prepaidRoute}/${purchase.id}/movements`);
 const [latestPackageUse, firstPackageUse] = packageMovements.filter((entry) => entry.movement === "use");
 await expectStatus(await post(`/api/accounting/journals/${firstPackageUse.journalEntryId}/reverse`), 409, "Reverse the newest package use first");
 await expectStatus(await post(`/api/accounting/journals/${latestPackageUse.journalEntryId}/reverse`), 201, "Restore a package use and its liability");
 assert.equal((await request<typeof balancesAfterPurchase>(prepaidRoute)).balances.find((row) => row.id === purchase.id)?.remaining, "65.34");
 const repeatedUse = await post(usePath, { serviceId: automationService.id });
 await expectStatus(repeatedUse, 200, "The restored package use can be booked again");
 assert.equal((await repeatedUse.json() as { remaining: number }).remaining, 1);
 const [newPackageUse] = await request<typeof packageMovements>(`${prepaidRoute}/${purchase.id}/movements`);
 await expectStatus(await post(`/api/accounting/journals/${newPackageUse.journalEntryId}/reverse`), 201, "Reverse the replacement service use");
 await expectStatus(await post(`${prepaidRoute}/${purchase.id}/movements`, {
   date: auditDate, amount: "65.34", movement: "refund", reason: "Confirmed refund test",
   accountId: cash.id, requestKey: randomUUID(), confirmed: true,
 }), 201, "Refund remaining package and close service access");
 await expectStatus(await post(usePath, { serviceId: automationService.id }), 409, "Prevent use after package refund");
 const clientPackagesAfterRefund = await request<Array<{ id: number; status: string }>>(`/api/clients/${expiryClient.id}/packages`);
 assert.equal(clientPackagesAfterRefund.find((entry) => entry.id === bought.id)?.status, "cancelled");
 const membershipPlan = await request<{ id: number }>("/api/membership-plans", {
   method: "POST", body: JSON.stringify({ name: "Stage 3 membership reversal", price: 30, validityDays: 30,
     services: [{ serviceId: automationService.id, quantity: 1 }] }),
 });
 const membershipPurchase = await request<{ id: number }>("/api/client-memberships", {
   method: "POST", body: JSON.stringify({ clientId: expiryClient.id, planId: membershipPlan.id, startDate: auditDate, paymentMethod: "cash" }),
 });
 const membershipBalance = (await request<typeof balancesAfterPurchase>(prepaidRoute)).balances.find(
   (row) => row.reference === `SALON-MEMBERSHIP-${membershipPurchase.id}`,
 )!;
 const membershipUse = `/api/client-memberships/${membershipPurchase.id}/use`;
 await expectStatus(await post(membershipUse, { serviceId: automationService.id }), 200, "Use a prepaid membership service");
 const [membershipMovement] = await request<typeof packageMovements>(`${prepaidRoute}/${membershipBalance.id}/movements`);
 await expectStatus(await post(`/api/accounting/journals/${membershipMovement.journalEntryId}/reverse`), 201, "Restore a membership use and liability");
 assert.equal((await request<typeof balancesAfterPurchase>(prepaidRoute)).balances.find((row) => row.id === membershipBalance.id)?.remaining, "30.00");
 await expectStatus(await post(membershipUse, { serviceId: automationService.id }), 200, "The restored membership service can be booked again");

 const expiredPurchase = await request<{ id: number }>("/api/client-packages", {
   method: "POST", body: JSON.stringify({ packageId: autoPackage.id, clientId: expiryClient.id, purchaseDate: dateBefore(60) }),
 });
 const expiredBalances = await request<typeof balancesAfterPurchase>(prepaidRoute);
 const expiredPackage = expiredBalances.balances.find((row) => row.reference === `SALON-PACKAGE-${expiredPurchase.id}`)!;
 const extensionPurchase = await request<{ id: number; expiryDate: string }>("/api/client-packages", {
   method: "POST", body: JSON.stringify({ packageId: autoPackage.id, clientId: expiryClient.id, purchaseDate: dateBefore(60) }),
 });
 const extensionBalance = (await request<typeof balancesAfterPurchase>(prepaidRoute)).balances.find(
   (row) => row.reference === `SALON-PACKAGE-${extensionPurchase.id}`,
 )!;
 const extendedDate = new Date(Date.now() + 7 * 86_400_000).toISOString().slice(0, 10);
 await expectStatus(await post(`${prepaidRoute}/${extensionBalance.id}/extend`, {
   previousExpiryDate: extensionPurchase.expiryDate, expiryDate: extendedDate, reason: "Customer accommodation",
 }), 200, "Extend an unused package before scheduled expiry");
 const scans = await Promise.all([runSalonPrepaidExpiry(), runSalonPrepaidExpiry()]);
 assert.deepEqual(scans.flatMap((scan) => scan.deferred), []);
 assert.deepEqual(scans.flatMap((scan) => scan.posted), [expiredPackage.id]);
 const afterExpiry = await request<typeof balancesAfterPurchase>(prepaidRoute);
 assert.equal(afterExpiry.balances.find((row) => row.id === expiredPackage.id)?.remaining, "0.00");
 assert.equal(afterExpiry.balances.find((row) => row.id === extensionBalance.id)?.remaining, "98.00");
 const expiryMovements = await request<Array<{ movement: string; status: string }>>(`${prepaidRoute}/${expiredPackage.id}/movements`);
 assert.equal(expiryMovements.filter((row) => row.movement === "expiry" && row.status === "posted").length, 1);
 assert.deepEqual((await runSalonPrepaidExpiry()).posted, []);
 await expectStatus(await post(`/api/client-packages/${extensionPurchase.id}/use`, { serviceId: automationService.id }),
   200, "Use the package in the salon after a ledger expiry extension");

 const giftBefore = await request<typeof balancesAfterPurchase>(prepaidRoute);
 const operationalGift = giftBefore.balances.find((row) => row.reference === `SALON-GIFT_CARD-${gift.id}`)!;
 assert.equal(operationalGift.remaining, "100.00");
 const walletPath = `/api/clients/${expiryClient.id}/wallet`;
 await expectStatus(await post(`${walletPath}/redeem`, {
   amount: 30, description: "Use part of promotional gift card", referenceType: "gift_card", referenceId: gift.id,
 }), 200, "Redeem face value against proportional gift liability");
 const afterGiftUse = await request<typeof balancesAfterPurchase>(prepaidRoute);
 assert.equal(afterGiftUse.balances.find((row) => row.id === operationalGift.id)?.remaining, "75.00");
 assert.equal((await request<{ balance: number }>(walletPath)).balance, 90);
 const [giftRedemption] = await request<typeof packageMovements>(`${prepaidRoute}/${operationalGift.id}/movements`);
 await expectStatus(await post(`/api/accounting/journals/${giftRedemption.journalEntryId}/reverse`), 201, "Restore a direct gift-card redemption");
 assert.equal((await request<{ balance: number }>(walletPath)).balance, 120);
 assert.equal((await request<typeof balancesAfterPurchase>(prepaidRoute)).balances.find((row) => row.id === operationalGift.id)?.remaining, "100.00");
 await expectStatus(await post(`${walletPath}/redeem`, {
   amount: 30, description: "Reuse restored gift card", referenceType: "gift_card", referenceId: gift.id,
 }), 200, "Redeem the restored gift-card amount again");
 await expectStatus(await post(`${prepaidRoute}/${operationalGift.id}/movements`, {
   date: auditDate, amount: "75.00", movement: "refund", reason: "Confirmed gift refund",
   accountId: cash.id, requestKey: randomUUID(), confirmed: true,
 }), 201, "Refund the remaining gift card and remove unspent face value from the wallet");
 assert.equal((await request<{ balance: number }>(walletPath)).balance, 0);

 const shortGiftType = await request<{ id: number }>("/api/gift-card-types", {
   method: "POST", body: JSON.stringify({ name: "Test expiring gift card", purchaseAmount: 20, creditAmount: 25, validityDays: 1 }),
 });
 const shortGift = await request<{ id: number }>("/api/gift-cards", {
   method: "POST", body: JSON.stringify({ clientId: expiryClient.id, typeId: shortGiftType.id, paymentMethod: "cash" }),
 });
 const shortBalance = (await request<typeof balancesAfterPurchase>(prepaidRoute)).balances.find(
   (row) => row.reference === `SALON-GIFT_CARD-${shortGift.id}`,
 )!;
 assert.equal((await request<{ balance: number }>(walletPath)).balance, 25);
 const giftExpiry = await runSalonPrepaidExpiry(new Date(Date.now() + 2 * 86_400_000));
 assert.deepEqual(giftExpiry.posted, [shortBalance.id]);
 assert.deepEqual(giftExpiry.deferred, []);
 assert.equal((await request<{ balance: number }>(walletPath)).balance, 0);
 assert.equal((await request<typeof balancesAfterPurchase>(prepaidRoute)).balances.find((row) => row.id === shortBalance.id)?.remaining, "0.00");

 const [bookingStaff] = await db.insert(staffTable).values({
   name: "Stage 3 booking stylist", email: `stage3-booking-${randomUUID()}@test.local`,
   passwordHash: "not-used", role: "stylist", isActive: true,
 }).returning();
 const bookingDate = new Date(Date.now() + 36 * 3_600_000).toISOString().slice(0, 10);
 await db.insert(workingHoursTable).values({
   staffId: bookingStaff.id, dayOfWeek: new Date(`${bookingDate}T12:00:00Z`).getUTCDay(), startTime: "09:00", endTime: "18:00",
 });
 const booked = await request<{ appointmentId: number; paymentStatus: string }>("/api/public/booking", {
   method: "POST", body: JSON.stringify({
     name: "Stage 3 booking customer", phone: "0500000036", staffId: bookingStaff.id,
     serviceId: automationService.id, date: bookingDate, startTime: "10:00",
   }),
 });
 assert.equal(booked.paymentStatus, "paid");
 const bookingRoute = `${prepaidRoute}/booking-payments`;
 const pendingBookings = await request<Array<{ id: number; amount: string }>>(bookingRoute);
 assert.equal(pendingBookings.find((row) => row.id === booked.appointmentId)?.amount, "100.00");
 const bookingApproval = `${bookingRoute}/${booked.appointmentId}/approve`;
 await expectStatus(await post(bookingApproval, {}), 400, "Require accountant confirmation for the booking payment");
 await expectStatus(await managerRequest(bookingApproval, {
   method: "POST", body: JSON.stringify({ confirmed: true }),
 }), 403, "Require permission to approve booking payments");
 const bookingApprovals = await Promise.all([post(bookingApproval, { confirmed: true }), post(bookingApproval, { confirmed: true })]);
 assert.deepEqual(bookingApprovals.map((response) => response.status).sort(), [200, 201]);
 const bookingIds = await Promise.all(bookingApprovals.map((response) => response.json() as Promise<{ id: number }>));
 assert.equal(bookingIds[0].id, bookingIds[1].id);
 assert.ok(!(await request<typeof pendingBookings>(bookingRoute)).some((row) => row.id === booked.appointmentId));
 type PostedBookingDeposit = { balances: Array<{ id: number; customerName: string; counterpartyId: number; remaining: string }> };
 const bookingDeposit = (await request<PostedBookingDeposit>(prepaidRoute)).balances.find((row) => row.id === bookingIds[0].id)!;
 assert.equal(bookingDeposit.remaining, "100.00");
 const bookingInvoiceResponse = await post(draftsPath, {
   ...invoiceInput, requestKey: randomUUID(), partyName: bookingDeposit.customerName, counterpartyId: bookingDeposit.counterpartyId,
   documentDate: auditDate, dueDate: auditDate, lines: [{ description: "Booking service", amount: "125.00" }],
 });
 await expectStatus(bookingInvoiceResponse, 201, "Create an invoice for the booked customer");
 const bookingInvoice = await bookingInvoiceResponse.json() as TaxDocument;
 await expectStatus(await post(`${draftsPath}/${bookingInvoice.id}/post`, {
   version: bookingInvoice.version, ledgerAccountId: revenue.id,
 }), 200, "Post the booked customer's invoice");
 await expectStatus(await post(`${prepaidRoute}/${bookingDeposit.id}/apply`, {
   invoiceId: bookingInvoice.id, date: auditDate, amount: "75.00", requestKey: randomUUID(), confirmed: true,
 }), 201, "Apply part of the approved booking deposit to the customer's invoice");
 assert.equal((await request<PostedBookingDeposit>(prepaidRoute)).balances.find((row) => row.id === bookingDeposit.id)?.remaining, "25.00");

 const walletClient = await request<{ id: number }>("/api/clients", {
   method: "POST", body: JSON.stringify({ name: "Sandbox wallet checkout customer", phone: "0500000037" }),
 });
 await db.update(clientsTable).set({ walletBalance: "10.00" }).where(eq(clientsTable.id, walletClient.id));
 async function buyWalletGift(purchaseAmount: number, creditAmount: number) {
   const type = await request<{ id: number }>("/api/gift-card-types", {
     method: "POST", body: JSON.stringify({ name: `Wallet checkout fixture AED ${creditAmount}`, purchaseAmount, creditAmount }),
   });
   return request<{ id: number }>("/api/gift-cards", {
     method: "POST", body: JSON.stringify({ clientId: walletClient.id, typeId: type.id, paymentMethod: "cash" }),
   });
 }
 const giftA = await buyWalletGift(40, 60);
 const giftB = await buyWalletGift(30, 40);
 const walletCheckoutStock = await request<{ id: number }>("/api/products", {
   method: "POST", body: JSON.stringify({ name: "Sandbox checkout item", price: 5, stockQuantity: 3, lowStockThreshold: 0 }),
 });
 const checkoutStockPath = `/api/products/${walletCheckoutStock.id}/internal-stock`;
 const checkoutWalletPath = `/api/clients/${walletClient.id}/wallet`;
 const checkoutRows = `${prepaidRoute}/wallet-checkouts`;
 const walletCashReport = `/api/accounting/cash-profit-loss?from=${auditDate}&to=${auditDate}`;
 const getWallet = () => request<{ balance: number; transactions: Array<{ referenceType: string; amount: number }> }>(checkoutWalletPath);
 const getStock = () => request<{ product: { stockQuantity: number }; movements: Array<{ reason: string }> }>(checkoutStockPath);
 const currentGifts = () => request<Array<{ id: number; remainingBalance: number }>>("/api/gift-cards");
 const startingBalance = await request<{ netProfit: number }>("/api/accounting/profit-loss");
 const startingCash = await request<{ totalRevenue: number }>(walletCashReport);
 const startingSales = await request<{ totalRevenue: number; totalTransactions: number }>("/api/sales/summary");
 const checkoutInput = {
   clientId: walletClient.id, staffId: login.user.id, paymentMethod: "wallet",
   items: [
     { type: "service", referenceId: automationService.id, name: "Wallet service", unitPrice: 100, quantity: 1 },
     { type: "product", referenceId: walletCheckoutStock.id, name: "Wallet item", unitPrice: 5, quantity: 1 },
   ],
 };
 async function makeCheckout(discount: number) {
   const sale = await request<{ id: number; total: number }>("/api/sales", {
     method: "POST", body: JSON.stringify({ ...checkoutInput, discount }),
   });
   const rows = await request<Array<{ saleId: number; journalId: number; voidedAt: string | null }>>(checkoutRows);
   const row = rows.find((entry) => entry.saleId === sale.id)!;
   assert.equal(row.voidedAt, null);
   return { ...sale, journalId: row.journalId, url: `/api/accounting/journals/${row.journalId}/reverse` };
 }
 assert.equal((await getWallet()).balance, 110);
 assert.equal((await getStock()).product.stockQuantity, 3);
 const walletSale = await makeCheckout(20);
 assert.equal(walletSale.total, 85);
 assert.equal((await getWallet()).balance, 25);
 assert.equal((await getStock()).product.stockQuantity, 2);
 const spentGifts = await currentGifts();
 assert.equal(spentGifts.find((gift) => gift.id === giftA.id)?.remainingBalance, 0);
 assert.equal(spentGifts.find((gift) => gift.id === giftB.id)?.remainingBalance, 15);
 await expectStatus(await managerRequest(walletSale.url, { method: "POST" }), 403, "Require prepaid permission to reverse wallet checkout");

 await expectStatus(await post(`${checkoutWalletPath}/redeem`, {
   amount: 5, description: "Newer gift use", referenceType: "gift_card", referenceId: giftB.id,
 }), 200, "Record a newer use from one of the checkout cards");
 await expectStatus(await post(walletSale.url), 409, "Protect newer gift-card use and roll back the whole attempted checkout reversal");
 assert.equal((await getWallet()).balance, 20);
 assert.equal((await currentGifts()).find((gift) => gift.id === giftA.id)?.remainingBalance, 0);
 assert.equal((await getStock()).product.stockQuantity, 2);
 const checkoutBalances = await request<typeof balancesAfterPurchase>(prepaidRoute);
 const giftBBalance = checkoutBalances.balances.find((row) => row.reference === `SALON-GIFT_CARD-${giftB.id}`)!;
 const [newerUse] = await request<typeof packageMovements>(`${prepaidRoute}/${giftBBalance.id}/movements`);
 await expectStatus(await post(`/api/accounting/journals/${newerUse.journalEntryId}/reverse`), 201, "Reverse the newer gift-card use first");

 const walletAttempts = await Promise.all([post(walletSale.url), post(walletSale.url)]);
 assert.deepEqual(walletAttempts.map((response) => response.status).sort(), [201, 409]);
 const accepted = walletAttempts.find((response) => response.ok)!;
 const walletReversal = await accepted.json() as { id: number; reversalOfId: number };
 assert.equal(walletReversal.reversalOfId, walletSale.journalId);
 await expectStatus(await post(`/api/accounting/journals/${walletReversal.id}/reverse`), 409, "Protect the checkout reversal journal itself");
 assert.equal((await getWallet()).balance, 110);
 assert.equal((await getWallet()).transactions.filter((row) => row.referenceType === "wallet_reversal" && row.amount === 85).length, 1);
 const restoredGifts = await currentGifts();
 assert.equal(restoredGifts.find((gift) => gift.id === giftA.id)?.remainingBalance, 60);
 assert.equal(restoredGifts.find((gift) => gift.id === giftB.id)?.remainingBalance, 40);
 const restoredStock = await getStock();
 assert.equal(restoredStock.product.stockQuantity, 3);
 assert.equal(restoredStock.movements.filter((row) => row.reason === "return_to_stock").length, 1);
 assert.ok((await request<{ voidedAt: string | null }>(`/api/sales/${walletSale.id}`)).voidedAt);

 const mixedSale = await makeCheckout(0);
 assert.equal(mixedSale.total, 105);
 assert.equal((await getWallet()).balance, 5);
 const walletPeriod = auditDate === today ? period : await request<{ id: number }>("/api/accounting/periods", {
   method: "POST", body: JSON.stringify({ name: "Wallet checkout period", startDate: auditDate, endDate: auditDate }),
 });
 await expectStatus(await post(`/api/accounting/periods/${walletPeriod.id}/close`), 200, "Close the wallet reversal date");
 await expectStatus(await post(mixedSale.url), 409, "Reject a wallet checkout reversal in a closed period");
 assert.equal((await getWallet()).balance, 5);
 assert.equal((await getStock()).product.stockQuantity, 2);
 assert.equal((await currentGifts()).find((gift) => gift.id === giftA.id)?.remainingBalance, 0);
 assert.equal((await request<{ voidedAt: string | null }>(`/api/sales/${mixedSale.id}`)).voidedAt, null);
 await expectStatus(await post(`/api/accounting/periods/${walletPeriod.id}/reopen`, {
   reason: "Finish the isolated wallet checkout rehearsal",
 }), 200, "Reopen the wallet reversal date");
 await expectStatus(await post(mixedSale.url), 201, "Restore both gift-card credit and ordinary wallet credit on the same checkout");
 assert.equal((await getWallet()).balance, 110);
 const restoredBalances = await request<typeof balancesAfterPurchase>(prepaidRoute);
 assert.equal(restoredBalances.balances.find((row) => row.reference === `SALON-GIFT_CARD-${giftA.id}`)?.remaining, "40.00");
 assert.equal(restoredBalances.balances.find((row) => row.id === giftBBalance.id)?.remaining, "30.00");
 assert.deepEqual(await request<typeof startingSales>("/api/sales/summary"), startingSales);
 const walletSales = await request<{ sales: unknown[] }>(`/api/finance/sales-log?clientId=${walletClient.id}`);
 assert.deepEqual(walletSales.sales, []);
 assert.equal(Math.round((await request<typeof startingBalance>("/api/accounting/profit-loss")).netProfit * 100), Math.round(startingBalance.netProfit * 100));
 assert.equal(Math.round((await request<typeof startingCash>(walletCashReport)).totalRevenue * 100), Math.round(startingCash.totalRevenue * 100));
 const finalTrial = await request<{ totalDebit: number; totalCredit: number }>("/api/accounting/trial-balance");
 assert.equal(Math.round(finalTrial.totalDebit * 100), Math.round(finalTrial.totalCredit * 100));
 console.log("STAGE3_WALLET_CHECKOUT_REVERSAL_PASS", JSON.stringify({
   walletBefore: 110, walletAfterMixedCheckout: 5, walletRestored: 110, trialBalanceDebits: finalTrial.totalDebit, trialBalanceCredits: finalTrial.totalCredit,
 }));

 await request("/api/auth/logout",{method:"POST"});
 console.log("STAGE3_SMOKE_PASS");
}
main().catch(e=>{console.error(e);process.exitCode=1;}).finally(() => expiryPool.end());
