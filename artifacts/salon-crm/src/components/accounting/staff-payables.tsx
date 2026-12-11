import { useRef, useState, type FormEvent } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";

type Payable = { id: number; staffId: number; kind: "tip" | "commission"; amount: string; periodFrom: string; periodTo: string; journalEntryId: number; payoutJournalId: number | null };
type StaffWorkspace = {
  staff: Array<{ id: number; name: string; isActive: boolean }>;
  funds: Array<{ id: number; code: string; name: string }>;
  items: Payable[];
  tips: Array<{ id: number; staffId: number; amount: string; createdAt: string }>;
  history: Array<{ id: number; staffId: number; salary: string; date: string; status: string; journalEntryId: number }>;
};
const key = ["accounting", "staff-payables"] as const;
const route = "/api/accounting/staff-payables";
const selectClass = "h-10 w-full rounded-md border border-input bg-background px-3 text-sm";

export function StaffPayables({ request, onLedgerChange }: {
  request: <T>(url: string, options?: RequestInit) => Promise<T>;
  onLedgerChange: () => Promise<void>;
}) {
  const client = useQueryClient();
  const data = useQuery({ queryKey: key, queryFn: () => request<StaffWorkspace>(route) });
  const [staff, setStaff] = useState("");
  const [kind, setKind] = useState("commission");
  const [choices, setChoices] = useState<number[]>([]);
  const [reverseId, setReverseId] = useState<number | null>(null);
  const [formKey, setFormKey] = useState(0);
  const requestId = useRef<{ data: string; key: string } | null>(null);
  const selected = data.data?.items.find((item) => choices.includes(item.id));
  const items = data.data?.items.filter((item) => String(item.staffId) === staff) ?? [];
  const tips = data.data?.tips.filter((tip) => String(tip.staffId) === staff) ?? [];
  const history = data.data?.history.filter((item) => String(item.staffId) === staff) ?? [];

  async function refresh() {
    setChoices([]);
    setReverseId(null);
    await Promise.all([
      client.invalidateQueries({ queryKey: key }),
      client.invalidateQueries({ queryKey: ["accounting", "statements"] }),
      onLedgerChange(),
    ]);
  }
  const save = useMutation({
    mutationFn: ({ path, body }: { path: string; body: object }) => request<{ id: number }>(path, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
    }),
    onSuccess: async () => {
      requestId.current = null;
      setFormKey((value) => value + 1);
      await refresh();
    },
  });
  const reverse = useMutation({
    mutationFn: (id: number) => request(`/api/accounting/journals/${id}/reverse`, { method: "POST" }),
    onSuccess: refresh,
  });
  function submit(event: FormEvent<HTMLFormElement>, action: "accrue" | "payout") {
    event.preventDefault();
    const values = Object.fromEntries(new FormData(event.currentTarget));
    const body = action === "accrue"
      ? { ...values, staffId: Number(staff), kind, tipId: Number(values.tipId), fundsAccountId: Number(values.fundsAccountId) }
      : { ...values, staffId: Number(staff), payableIds: choices, fundsAccountId: Number(values.fundsAccountId) };
    const serialized = JSON.stringify({ action, body });
    if (requestId.current?.data !== serialized) requestId.current = { data: serialized, key: crypto.randomUUID() };
    save.mutate({ path: action === "accrue" ? route : `${route}/payout`, body: { ...body, confirmed: values.confirmed === "on", requestKey: requestId.current.key } });
  }

  function reverseButton(id: number) {
    return reverseId === id
      ? <div className="flex gap-2">
          <Button type="button" size="sm" variant="outline" disabled={reverse.isPending} onClick={() => reverse.mutate(id)}>Confirm reversal</Button>
          <Button type="button" size="sm" variant="ghost" disabled={reverse.isPending} onClick={() => setReverseId(null)}>Cancel</Button>
        </div>
      : <Button type="button" size="sm" variant="outline" disabled={reverse.isPending} onClick={() => { reverse.reset(); setReverseId(id); }}>Reverse</Button>;
  }

  const fundOptions = data.data?.funds.map((account) => <option key={account.id} value={account.id}>{account.code} · {account.name}</option>);
  const disallowStaffChange = save.isPending || reverse.isPending;
  return <section className="space-y-4" aria-label="Staff payables">
    <label className="block max-w-sm space-y-1 text-sm">Employee
      <select className={selectClass} value={staff} disabled={disallowStaffChange} onChange={(event) => {
        setStaff(event.target.value);
        setChoices([]);
        setReverseId(null);
        save.reset();
        reverse.reset();
      }}>
        <option value="">Choose employee</option>
        {data.data?.staff.map((member) => <option key={member.id} value={member.id}>{member.name}{!member.isActive && " · Inactive"}</option>)}
      </select>
    </label>
    {data.isPending && <p role="status" className="text-sm">Loading staff payables…</p>}
    {data.error && <p role="alert" className="text-sm text-destructive">{data.error.message}</p>}
    {staff && <>
      {save.error && <p role="alert" className="text-sm text-destructive">{save.error.message}</p>}
      {save.isSuccess && <p role="status" className="text-sm">Accounting entry recorded.</p>}
      {reverse.error && <p role="alert" className="text-sm text-destructive">{reverse.error.message}</p>}
      <form key={`accrue-${staff}-${formKey}`} className="space-y-3 rounded-xl border p-4" onSubmit={(event) => submit(event, "accrue")}>
        <h2 className="font-medium">Record an amount owed to staff</h2>
        <fieldset className="grid gap-3 sm:grid-cols-2" disabled={save.isPending}>
          <label className="space-y-1 text-sm">Type
            <select className={selectClass} value={kind} onChange={(event) => setKind(event.target.value)}>
              <option value="commission">Approved commission</option>
              <option value="tip">Collected tip</option>
            </select>
          </label>
          {kind === "tip" ? <>
            <label className="space-y-1 text-sm">Tip record
              <select name="tipId" className={selectClass} required defaultValue="">
                <option value="">Choose tip</option>
                {tips.map((tip) => <option key={tip.id} value={tip.id}>{tip.createdAt.slice(0, 10)} · Tip #{tip.id} · AED {tip.amount}</option>)}
              </select>
            </label>
            <label className="space-y-1 text-sm">Account that received the tip
              <select name="fundsAccountId" className={selectClass} required defaultValue=""><option value="">Choose account</option>{fundOptions}</select>
            </label>
          </> : <label className="space-y-1 text-sm">Commission amount (AED)<Input name="amount" inputMode="decimal" pattern="[0-9]+([.][0-9]{1,2})?" required /></label>}
          <label className="space-y-1 text-sm">Pay period from<Input name="periodFrom" type="date" required /></label>
          <label className="space-y-1 text-sm">Pay period through<Input name="periodTo" type="date" required /></label>
          <label className="space-y-1 text-sm">Posting date<Input name="date" type="date" required /></label>
          <label className="space-y-1 text-sm">Approval or receipt reference<Input name="memo" maxLength={160} required /></label>
          <label className="flex items-center gap-2 text-sm sm:col-span-2"><input type="checkbox" name="confirmed" required />
            {kind === "tip" ? "I verified the receipt and confirmed that this tip hasn’t been posted to the ledger." : "I verified the approved commission for this period."}
          </label>
        </fieldset>
        <Button type="submit" disabled={save.isPending}>Record payable</Button>
      </form>
      <form key={`payout-${staff}-${formKey}`} className="space-y-3 rounded-xl border p-4" onSubmit={(event) => submit(event, "payout")}>
        <h2 className="font-medium">Record a staff payout</h2>
        {items.length === 0 && <p className="text-sm text-muted-foreground">No staff payables recorded.</p>}
        {items.map((item) => {
          const samePeriod = !selected || (selected.periodFrom === item.periodFrom && selected.periodTo === item.periodTo);
          return <div className="flex flex-wrap items-center justify-between gap-2 border-b pb-2 text-sm" key={item.id}>
            <label className="flex items-center gap-2">
              <input type="checkbox" checked={choices.includes(item.id)} disabled={item.payoutJournalId !== null || !samePeriod || save.isPending}
                onChange={(event) => setChoices((ids) => event.target.checked ? [...ids, item.id] : ids.filter((id) => id !== item.id))} />
              <span className="capitalize">{item.kind} · AED {item.amount} · {item.periodFrom} through {item.periodTo}{item.payoutJournalId && " · Paid"}</span>
            </label>
            {item.payoutJournalId === null && reverseButton(item.journalEntryId)}
          </div>;
        })}
        <fieldset className="grid gap-3 sm:grid-cols-2" disabled={!choices.length || save.isPending}>
          <label className="space-y-1 text-sm">Base salary included (AED)<Input name="salary" defaultValue="0.00" inputMode="decimal" pattern="[0-9]+([.][0-9]{1,2})?" required /></label>
          <label className="space-y-1 text-sm">Payment date<Input name="date" type="date" required /></label>
          <label className="space-y-1 text-sm">Payment account
            <select name="fundsAccountId" className={selectClass} required defaultValue=""><option value="">Choose account</option>{fundOptions}</select>
          </label>
          <label className="space-y-1 text-sm">Payment reference<Input name="reference" maxLength={160} required /></label>
          <label className="flex items-center gap-2 text-sm sm:col-span-2"><input type="checkbox" name="confirmed" required /> I verified that the employee received this amount.</label>
        </fieldset>
        <Button type="submit" disabled={!choices.length || save.isPending}>Record payout</Button>
      </form>
      {history.length > 0 && <div className="space-y-2 rounded-xl border p-4">
        <h2 className="font-medium">Payout history</h2>
        {history.map((row) => <div key={row.id} className="flex flex-wrap items-center justify-between gap-3 border-b pb-2 text-sm">
          <span>{row.date} · Journal #{row.journalEntryId} · {Number(row.salary) > 0 ? `Includes AED ${row.salary} salary` : "Separate payout"}{row.status === "reversed" && " · Reversed"}</span>
          {row.status === "posted" && reverseButton(row.journalEntryId)}
        </div>)}
      </div>}
    </>}
  </section>;
}
