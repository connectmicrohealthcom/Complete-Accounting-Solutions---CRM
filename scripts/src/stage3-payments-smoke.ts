import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

type Account = { id: number; code: string };
type Payment = { id: number; status: string; postingId: number | null };
type Balance = { id: number; journalId: number; remaining: string; pending: string; available: string };
type Workspace = { balances: Balance[]; history: Array<{ payment: Payment }> };

export async function smokeAccountingPayments(
  baseUrl: string, adminCookie: string, managerCookie: string, managerId: number, today: string, accounts: Account[],
) {
  const payments = "/api/accounting/payments";
  const findAccount = (code: string) => {
    const account = accounts.find((item) => item.code === code);
    assert.ok(account, `Missing account ${code}`);
    return account.id;
  };
  async function call<T = unknown>(
    path: string, method = "GET", body?: object, expected = 200, cookie = adminCookie,
  ) {
    const response = await fetch(baseUrl + path, {
      method, headers: { "Content-Type": "application/json", Cookie: cookie },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const data = await response.json();
    assert.equal(response.status, expected, `${method} ${path}: ${JSON.stringify(data)}`);
    return data as T;
  }
  const workspace = () => call<Workspace>(payments);
  async function journal(description: string, debit: string, credit: string, amount: string) {
    return call<{ id: number }>("/api/accounting/journals", "POST", {
      entryDate: today, description,
      lines: [{ accountId: findAccount(debit), debit: amount }, { accountId: findAccount(credit), credit: amount }],
    }, 201);
  }
  const receivable = await journal("Dummy customer balance", "1100", "4000", "300.00");
  const payable = await journal("Dummy supplier balance", "6000", "2000", "80.25");
  const findBalance = async (id: number) => (await workspace()).balances.find((item) => item.journalId === id);
  const customer = await findBalance(receivable.id);
  const supplier = await findBalance(payable.id);
  assert.ok(customer && supplier);
  const customerPayload = {
    requestKey: randomUUID(), sourceLineId: customer.id, fundsAccountId: findAccount("1010"),
    paymentDate: today, amount: "120.00", reference: "Fixture card receipt",
  };
  const pending = await call<Payment>(payments, "POST", customerPayload, 201, managerCookie);
  assert.equal(pending.status, "pending");
  assert.equal(pending.postingId, null);
  const replay = await call<Payment>(payments, "POST", customerPayload, 200, managerCookie);
  assert.equal(replay.id, pending.id);
  const reserved = await findBalance(receivable.id);
  assert.equal(reserved?.remaining, "300.00");
  assert.equal(reserved?.pending, "120.00");
  assert.equal(reserved?.available, "180.00");
  await call(payments, "POST", { ...customerPayload, requestKey: randomUUID(), amount: "180.01" }, 409);
  await call(`${payments}/${pending.id}/approve`, "POST", undefined, 403, managerCookie);
  await call(`${payments}/approvers/${managerId}`, "PUT", { allowed: true });

  const [approved, retry] = await Promise.all([
    call<Payment>(`${payments}/${pending.id}/approve`, "POST", undefined, 200, managerCookie),
    call<Payment>(`${payments}/${pending.id}/approve`, "POST", undefined, 200, managerCookie),
  ]);
  assert.equal(approved.status, "approved");
  assert.ok(approved.postingId);
  assert.equal(approved.postingId, retry.postingId);
  const partial = await findBalance(receivable.id);
  assert.equal(partial?.remaining, "180.00");
  assert.equal(partial?.pending, "0.00");

  const full = await call<Payment>(payments, "POST", {
    ...customerPayload, requestKey: randomUUID(), amount: "180.00",
  }, 201);
  await call(`${payments}/${full.id}/approve`, "POST");
  assert.equal(await findBalance(receivable.id), undefined);

  const supplierPayment = await call<Payment>(payments, "POST", {
    requestKey: randomUUID(), sourceLineId: supplier.id, fundsAccountId: findAccount("1020"),
    paymentDate: today, amount: "80.25",
  }, 201);
  const supplierApproved = await call<Payment>(`${payments}/${supplierPayment.id}/approve`, "POST");
  assert.equal(await findBalance(payable.id), undefined);
  assert.ok(supplierApproved.postingId);

  const journals = await call<Array<{ entry: { id: number; referenceId: number | null; referenceType: string | null };
    lines: Array<{ accountId: number; debit: string; credit: string }> }>>("/api/accounting/journals");
  const customerPosting = journals.filter((item) => item.entry.referenceType === "accounting_payment" && item.entry.referenceId === pending.id);
  assert.equal(customerPosting.length, 1);
  assert.ok(customerPosting[0].lines.some((line) => line.accountId === findAccount("1010") && line.debit === "120.00"));
  const supplierPosting = journals.find((item) => item.entry.id === supplierApproved.postingId);
  assert.ok(supplierPosting?.lines.some((line) => line.accountId === findAccount("2000") && line.debit === "80.25"));
  await call(`/api/accounting/journals/${receivable.id}/reverse`, "POST", undefined, 409);
  await call(`${payments}/approvers/${managerId}`, "PUT", { allowed: false });
  await call(`/api/accounting/journals/${approved.postingId}/reverse`, "POST", undefined, 403, managerCookie);
  await call(`/api/accounting/journals/${approved.postingId}/reverse`, "POST", undefined, 201);
  assert.equal((await findBalance(receivable.id))?.remaining, "120.00");

  const cancelled = await call<Payment>(payments, "POST", {
    ...customerPayload, requestKey: randomUUID(), amount: "120.00",
  }, 201);
  await call(`${payments}/${cancelled.id}/cancel`, "POST");
  assert.equal((await findBalance(receivable.id))?.available, "120.00");
  const { id } = await call<Payment>(payments, "POST", {
    ...customerPayload, requestKey: randomUUID(), amount: "1.00",
  }, 201);
  return id;
}
