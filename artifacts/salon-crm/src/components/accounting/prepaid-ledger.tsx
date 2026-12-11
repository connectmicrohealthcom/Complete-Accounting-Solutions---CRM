import { useRef, useState, type FormEvent } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";

type Account = { id: number; code: string; name: string };
type Balance = { id: number; kind: keyof typeof kinds; customerName: string; counterpartyId: number | null; reference: string; date: string; remaining: string; originalAmount: string; expiryDate: string | null; journalEntryId: number };
type BookingPayment = { id: number; reference: string; date: string; customerName: string; amount: string };
type WalletCheckout = { saleId: number; journalId: number; date: string; customerName: string; amount: string; voidedAt: string | null };
type Invoice = { id: number; heading: string; date: string; available: string };
type Movement = { id: number; movement: string; amount: string; date: string; journalEntryId: number; status: string };
const kinds = { deposit: "Booking deposit", gift_card: "Gift card", wallet: "Wallet credit", package: "Package", membership: "Membership" };
const route = "/api/accounting/prepaid-ledger";
const key = ["accounting", "prepaid-ledger"] as const;
const selectClass = "h-10 w-full rounded-md border border-input bg-background px-3 text-sm";
const amountPattern = "[0-9]+([.][0-9]{1,2})?";

export function PrepaidLedger({ request, accounts, onLedgerChange }: {
  request: <T>(url: string, options?: RequestInit) => Promise<T>;
  accounts: Array<Account & { type: string; isActive: boolean }>;
  onLedgerChange: () => Promise<void>;
}) {
  const client = useQueryClient();
  const [customerId, setCustomerId] = useState("");
  const [customerName, setCustomerName] = useState("");
  const [selected, setSelected] = useState<number | null>(null);
  const [movement, setMovement] = useState("use");
  const [formKey, setFormKey] = useState(0);
  const [bookingId, setBookingId] = useState<number | null>(null);
  const [reverseId, setReverseId] = useState<number | null>(null);
  const last = useRef<{ fields: string; key: string } | null>(null);
  const data = useQuery({ queryKey: key, queryFn: () => request<{ balances: Balance[]; funds: Account[]; customers: Array<{ id: number; name: string }> }>(route) });
  const bookingPayments = useQuery({
    queryKey: [...key, "booking-payments"],
    queryFn: () => request<BookingPayment[] | null>(`${route}/booking-payments`),
  });
  const walletCheckouts = useQuery({
    queryKey: [...key, "wallet-checkouts"],
    queryFn: () => request<WalletCheckout[] | null>(`${route}/wallet-checkouts`),
  });
  const booking = bookingPayments.data?.find((row) => row.id === bookingId);
  const balance = data.data?.balances.find((item) => item.id === selected);
  const history = useQuery({ queryKey: [...key, selected], queryFn: () => request<Movement[]>(`${route}/${selected}/movements`), enabled: !!selected });
  const invoices = useQuery({
    queryKey: [...key, "invoices", selected],
    queryFn: () => request<Invoice[]>(`${route}/${selected}/invoices`),
    enabled: balance?.kind === "deposit" && balance.counterpartyId !== null && Number(balance.remaining) > 0,
  });
  const funds = data.data?.funds ?? [];
  const options = movement === "refund" ? funds : accounts.filter((account) => account.isActive &&
    (account.type === "revenue" || (movement === "expiry" && account.type === "liability")));
  async function refresh() {
    setReverseId(null);
    await Promise.all([
      client.invalidateQueries({ queryKey: key }),
      client.invalidateQueries({ queryKey: ["accounting", "statements"] }),
      client.invalidateQueries({ queryKey: ["accounting", "payments"] }),
      client.invalidateQueries({ queryKey: ["accounting", "document-credits"] }),
      onLedgerChange(),
    ]);
  }
  const save = useMutation({
    mutationFn: ({ url, body }: { url: string; body: object }) => request(url, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
    }),
    onSuccess: async (_result, variables) => {
      last.current = null;
      if (variables.url === route) { setCustomerId(""); setCustomerName(""); }
      setFormKey((value) => value + 1);
      await refresh();
    },
  });
  const approveBooking = useMutation({
    mutationFn: (id: number) => request<{ id: number }>(`${route}/booking-payments/${id}/approve`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ confirmed: true }),
    }),
    onSuccess: async ({ id }) => {
      setBookingId(null);
      setSelected(id);
      await refresh();
    },
  });
  const reversal = useMutation({
    mutationFn: (id: number) => request(`/api/accounting/journals/${id}/reverse`, { method: "POST" }),
    onSuccess: refresh,
  });
  function submit(event: FormEvent<HTMLFormElement>, action: "open" | "change" | "extend" | "apply") {
    event.preventDefault();
    const fields = Object.fromEntries(new FormData(event.currentTarget));
    const serialized = JSON.stringify({ action, selected, movement, fields });
    if (last.current?.fields !== serialized) last.current = { fields: serialized, key: crypto.randomUUID() };
    const url = action === "open" ? route : `${route}/${selected}/${action === "change" ? "movements" : action}`;
    save.mutate({
      url, body: { ...fields, movement, counterpartyId: Number(customerId) || null, invoiceId: Number(fields.invoiceId), fundsAccountId: Number(fields.fundsAccountId), accountId: Number(fields.accountId),
        confirmed: fields.confirmed === "on", requestKey: last.current.key, previousExpiryDate: balance?.expiryDate },
    });
  }
  function reverseControl(id: number) {
    return reverseId === id
      ? <div className="flex gap-2">
          <Button type="button" size="sm" variant="outline" disabled={reversal.isPending} onClick={() => reversal.mutate(id)}>Confirm reversal</Button>
          <Button type="button" size="sm" variant="ghost" disabled={reversal.isPending} onClick={() => setReverseId(null)}>Cancel</Button>
        </div>
      : <Button type="button" size="sm" variant="outline" disabled={reversal.isPending} onClick={() => { reversal.reset(); setReverseId(id); }}>Reverse</Button>;
  }
  return <section className="space-y-4" aria-label="Prepaid balances">
    {data.isPending && <p role="status">Loading prepaid balances…</p>}
    {data.error && <p role="alert" className="text-sm text-destructive">{data.error.message}</p>}
    {save.error && <p role="alert" className="text-sm text-destructive">{save.error.message}</p>}
    {save.isSuccess && <p role="status" className="text-sm">Prepaid entry saved.</p>}
    {reversal.error && <p role="alert" className="text-sm text-destructive">{reversal.error.message}</p>}
    {bookingPayments.error && <p role="alert" className="text-sm text-destructive">{bookingPayments.error.message}</p>}
    {bookingPayments.data && <section className="space-y-3 rounded-xl border p-4">
      <h2 className="font-medium">Test booking payments</h2>
      {bookingPayments.data.length ? <label className="block space-y-1 text-sm">Paid booking
        <select className={selectClass} value={bookingId ?? ""} disabled={approveBooking.isPending} onChange={(event) => {
          setBookingId(Number(event.target.value) || null);
          approveBooking.reset();
        }}>
          <option value="">Choose a booking payment</option>
          {bookingPayments.data.map((row) => <option key={row.id} value={row.id}>
            #{row.id} · {row.customerName} · AED {row.amount} · {row.date}
          </option>)}
        </select>
      </label> : <p className="text-sm text-muted-foreground">No test booking payments await approval.</p>}
      {booking && <form className="space-y-2" key={booking.id} onSubmit={(event) => {
        event.preventDefault();
        approveBooking.mutate(booking.id);
      }}>
        <p className="text-sm">Payment reference {booking.reference}</p>
        <label className="flex items-center gap-2 text-sm"><input type="checkbox" required /> I verified this payment should be recorded as a booking deposit.</label>
        <Button type="submit" disabled={approveBooking.isPending}>Approve deposit</Button>
      </form>}
      {approveBooking.error && <p role="alert" className="text-sm text-destructive">{approveBooking.error.message}</p>}
      {approveBooking.isSuccess && <p role="status" className="text-sm">Booking deposit approved.</p>}
    </section>}
    {walletCheckouts.error && <p role="alert" className="text-sm text-destructive">{walletCheckouts.error.message}</p>}
    {!!walletCheckouts.data?.length && <section className="space-y-2 rounded-xl border p-4">
      <h2 className="font-medium">Recent wallet checkouts</h2>
      {walletCheckouts.data.map((row) => <div key={row.saleId} className="flex flex-wrap items-center justify-between gap-2 border-t pt-2 text-sm">
        <p>Sale #{row.saleId} · {row.customerName} · AED {row.amount} · {row.date}{row.voidedAt && " · Reversed"}</p>
        {!row.voidedAt && reverseControl(row.journalId)}
      </div>)}
    </section>}
    <form key={`open-${formKey}`} className="space-y-3 rounded-xl border p-4" onSubmit={(event) => submit(event, "open")}>
      <h2 className="font-medium">Record prepaid money received</h2>
      <fieldset className="grid gap-3 sm:grid-cols-2" disabled={save.isPending}>
        <label className="space-y-1 text-sm">Prepaid type
          <select name="kind" className={selectClass}>
            {Object.entries(kinds).map(([value, title]) => <option key={value} value={value}>{title}</option>)}
          </select>
        </label>
        <label className="space-y-1 text-sm">Saved customer (optional)
          <select className={selectClass} value={customerId} onChange={(event) => {
            setCustomerId(event.target.value);
            const saved = data.data?.customers.find((row) => String(row.id) === event.target.value);
            if (saved) setCustomerName(saved.name);
          }}>
            <option value="">Enter name manually</option>
            {data.data?.customers.map((row) => <option value={row.id} key={row.id}>{row.name} · #{row.id}</option>)}
          </select>
        </label>
        <label className="space-y-1 text-sm">Customer<Input name="customerName" value={customerName}
          readOnly={customerId !== ""} onChange={(event) => setCustomerName(event.target.value)} maxLength={160} required /></label>
        <label className="space-y-1 text-sm">Booking, card or payment reference<Input name="reference" maxLength={100} required /></label>
        <label className="space-y-1 text-sm">Amount received (AED)<Input name="amount" inputMode="decimal" pattern={amountPattern} required /></label>
        <label className="space-y-1 text-sm">Receipt date<Input name="date" type="date" required /></label>
        <label className="space-y-1 text-sm">Expiry date (optional)<Input name="expiryDate" type="date" /></label>
        <label className="space-y-1 text-sm">Cash or bank account
          <select name="fundsAccountId" className={selectClass} required defaultValue=""><option value="">Choose account</option>
            {funds.map((account) => <option key={account.id} value={account.id}>{account.code} · {account.name}</option>)}
          </select>
        </label>
        <label className="flex items-center gap-2 text-sm sm:col-span-2"><input type="checkbox" name="confirmed" required /> I verified the receipt, the amount to post as a liability, and that it hasn’t been entered in the ledger.</label>
      </fieldset>
      <Button type="submit" disabled={save.isPending}>Post receipt</Button>
    </form>
    {!!data.data?.balances.length && <label className="block max-w-xl space-y-1 text-sm">Choose a prepaid balance
      <select value={selected ?? ""} className={selectClass} onChange={(event) => {
        setSelected(Number(event.target.value) || null); setReverseId(null); save.reset(); reversal.reset();
      }}>
        <option value="">Choose balance</option>
        {data.data.balances.map((row) => <option key={row.id} value={row.id}>{row.reference} · {row.customerName} · {kinds[row.kind]} · AED {row.remaining} left</option>)}
      </select>
    </label>}
    {balance && <section className="space-y-4 rounded-xl border p-4">
      <div className="flex flex-wrap justify-between gap-2">
        <div>
          <h2 className="font-medium">{kinds[balance.kind]} · {balance.reference}</h2>
          <p className="text-sm">AED {balance.remaining} left of AED {balance.originalAmount}{balance.expiryDate && ` · Expires ${balance.expiryDate}`}</p>
        </div>
        {Number(balance.remaining) === Number(balance.originalAmount) && reverseControl(balance.journalEntryId)}
      </div>
      {Number(balance.remaining) > 0 && <form key={`change-${balance.id}-${formKey}`} className="space-y-3" onSubmit={(event) => submit(event, "change")}>
        <fieldset className="grid gap-3 sm:grid-cols-2" disabled={save.isPending}>
          <label className="space-y-1 text-sm">Action
            <select className={selectClass} value={movement} onChange={(event) => setMovement(event.target.value)}>
              <option value="use">Recognize use</option><option value="refund">Record refund</option><option value="expiry">Record expiry</option>
            </select>
          </label>
          <label className="space-y-1 text-sm">Amount (AED)<Input name="amount" inputMode="decimal" pattern={amountPattern} required /></label>
          <label className="space-y-1 text-sm">Date<Input name="date" type="date" min={balance.date} required /></label>
          <label className="space-y-1 text-sm">Approved account
            <select key={movement} name="accountId" className={selectClass} required defaultValue=""><option value="">Choose account</option>
              {options.map((account) => <option key={account.id} value={account.id}>{account.code} · {account.name}</option>)}
            </select>
          </label>
          <label className="space-y-1 text-sm">Reason or transaction reference<Input name="reason" maxLength={180} required /></label>
          <label className="flex items-center gap-2 text-sm sm:col-span-2"><input type="checkbox" name="confirmed" required /> I verified this change and its accounting treatment.</label>
        </fieldset>
        <Button type="submit" disabled={save.isPending}>Post change</Button>
      </form>}
      {balance.kind === "deposit" && balance.counterpartyId !== null && Number(balance.remaining) > 0 && <details className="border-t pt-2">
        <summary className="cursor-pointer text-sm font-medium">Apply deposit to an invoice</summary>
        {invoices.error && <p role="alert" className="text-sm text-destructive">{invoices.error.message}</p>}
        {invoices.isSuccess && invoices.data.length === 0 && <p className="mt-2 text-sm text-muted-foreground">No available invoices for this customer.</p>}
        {!!invoices.data?.length && <form key={`apply-${balance.id}-${formKey}`} className="mt-2 space-y-2" onSubmit={(event) => submit(event, "apply")}>
          <fieldset className="grid gap-3 sm:grid-cols-2" disabled={save.isPending}>
            <label className="space-y-1 text-sm sm:col-span-2">Posted invoice
              <select name="invoiceId" required defaultValue="" className={selectClass}>
                <option value="">Choose invoice</option>
                {invoices.data.map((row) => <option key={row.id} value={row.id}>{row.heading} #{row.id} · {row.date} · AED {row.available} available</option>)}
              </select>
            </label>
            <label className="space-y-1 text-sm">Amount (AED)<Input name="amount" inputMode="decimal" pattern={amountPattern} required /></label>
            <label className="space-y-1 text-sm">Application date<Input name="date" type="date" min={balance.date} required /></label>
            <label className="flex items-center gap-2 text-sm sm:col-span-2"><input type="checkbox" name="confirmed" required /> Apply this amount from the deposit to the selected invoice.</label>
          </fieldset>
          <Button type="submit" disabled={save.isPending}>Apply deposit</Button>
        </form>}
      </details>}
      {balance.expiryDate && Number(balance.remaining) > 0 && <details className="border-t pt-2">
        <summary className="cursor-pointer text-sm font-medium">Extend this ledger balance</summary>
        <form key={`extend-${balance.id}-${formKey}`} className="mt-2 space-y-2" onSubmit={(event) => submit(event, "extend")}>
          <div className="grid gap-2 sm:grid-cols-2">
            <label className="space-y-1 text-sm">New expiry date<Input name="expiryDate" type="date" required /></label>
            <label className="space-y-1 text-sm">Reason<Input name="reason" maxLength={180} required /></label>
          </div>
          <Button type="submit" variant="outline" disabled={save.isPending}>Save expiry</Button>
        </form>
      </details>}
      {history.error && <p role="alert" className="text-sm text-destructive">{history.error.message}</p>}
      {history.data?.map((row) => <div key={row.id} className="flex flex-wrap items-center justify-between gap-2 border-t pt-2 text-sm">
        <p className="capitalize">{row.movement === "apply" ? "Applied to invoice" : row.movement} · AED {row.amount} · {row.date} · Journal #{row.journalEntryId}{row.status === "reversed" && " · Reversed"}</p>
        {row.status === "posted" && reverseControl(row.journalEntryId)}
      </div>)}
    </section>}
  </section>;
}
