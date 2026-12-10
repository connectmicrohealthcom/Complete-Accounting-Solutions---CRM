import { useRef, useState, type FormEvent } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";

type Balance = { id: number; journalId: number; description: string; accountCode: string; available: string };
type Account = { id: number; name: string; code: string };
type Selection = { key: number; source: string };
const selectClass = "h-10 w-full rounded-md border border-input bg-background px-3 text-sm";

export function SplitPaymentForm({ balances, accounts, request }: {
  balances: Balance[]; accounts: Account[];
  request: <T>(url: string, options?: RequestInit) => Promise<T>;
}) {
  const client = useQueryClient();
  const [choices, setChoices] = useState<Selection[]>([{ key: 0, source: "" }, { key: 1, source: "" }]);
  const nextKey = useRef(2);
  const last = useRef<{ data: string; key: string } | null>(null);
  const available = balances.filter((balance) => Number(balance.available) > 0);
  const direction = available.find((balance) => choices.some((choice) => choice.source === String(balance.id)))?.accountCode;
  const funds = accounts.filter((account) => direction !== "2000" || account.code !== "1010");
  const canSplit = ["1100", "2000"].some((code) => available.filter((balance) => balance.accountCode === code).length > 1);
  const submitPayment = useMutation({
    mutationFn: (body: object) => request<{ id: number }>("/api/accounting/payment-batches", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
    }),
    onSuccess: async () => {
      last.current = null;
      setChoices([{ key: nextKey.current++, source: "" }, { key: nextKey.current++, source: "" }]);
      await client.invalidateQueries({ queryKey: ["accounting", "payments"] });
    },
  });

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    const body = {
      allocations: choices.map(({ key, source }) => ({ sourceLineId: Number(source), amount: fields.get(`amount-${key}`) })),
      fundsAccountId: Number(fields.get("funds")),
      paymentDate: fields.get("date"),
      reference: fields.get("reference"),
      confirmed: fields.get("confirmed") === "on",
    };
    const data = JSON.stringify(body);
    if (last.current?.data !== data) last.current = { data, key: crypto.randomUUID() };
    submitPayment.mutate({ ...body, requestKey: last.current.key });
  }

  return <details className="rounded-xl border p-4">
    <summary className="cursor-pointer font-medium">Split one payment across balances</summary>
    {submitPayment.isSuccess && <p role="status" className="mt-3 text-sm">Split payment #{submitPayment.data.id} is pending approval.</p>}
    {!canSplit ? <p className="mt-2 text-sm text-muted-foreground">At least two open customer balances or two open supplier balances are required.</p> :
      <form className="mt-3 space-y-3" onSubmit={submit}>
        <fieldset className="space-y-3" disabled={submitPayment.isPending}>
          {choices.map(({ key, source }, index) => <div key={key} className="grid items-end gap-2 sm:grid-cols-[1fr_9rem_auto]">
            <label className="space-y-1 text-sm">Balance {index + 1}
              <select className={selectClass} required value={source} onChange={(event) => setChoices((rows) =>
                rows.map((row) => row.key === key ? { ...row, source: event.target.value } : row))}>
                <option value="">Choose balance</option>
                {available.filter((balance) => String(balance.id) === source ||
                  ((!direction || balance.accountCode === direction) && !choices.some((row) => row.source === String(balance.id))))
                  .map((balance) => <option key={balance.id} value={balance.id}>#{balance.journalId} · {balance.description} · AED {balance.available}</option>)}
              </select>
            </label>
            <label className="space-y-1 text-sm">Amount (AED)<Input name={`amount-${key}`} inputMode="decimal" required pattern="[0-9]+([.][0-9]{1,2})?" /></label>
            <Button type="button" variant="ghost" aria-label={`Remove balance ${index + 1}`} disabled={choices.length === 2}
              onClick={() => setChoices((rows) => rows.filter((row) => row.key !== key))}>Remove</Button>
          </div>)}
          <Button type="button" variant="outline" disabled={choices.length >= 20 || choices.length >= available.filter((row) => !direction || row.accountCode === direction).length}
            onClick={() => setChoices((rows) => [...rows, { key: nextKey.current++, source: "" }])}>Add balance</Button>
          <div className="grid gap-2 sm:grid-cols-2">
            <label className="space-y-1 text-sm">Payment account
              <select name="funds" className={selectClass} required defaultValue="">
                <option value="">Choose account</option>
                {funds.map((account) => <option key={account.id} value={account.id}>{account.code} · {account.name}</option>)}
              </select>
            </label>
            <label className="space-y-1 text-sm">Payment date<Input name="date" type="date" required /></label>
            <label className="space-y-1 text-sm sm:col-span-2">Receipt or transfer reference (optional)<Input name="reference" maxLength={200} /></label>
          </div>
          <label className="flex items-center gap-2 text-sm"><input type="checkbox" name="confirmed" required />
            These amounts belong to the same receipt or transfer.
          </label>
        </fieldset>
        {submitPayment.error && <p role="alert" className="text-sm text-destructive">{submitPayment.error.message}</p>}
        <Button type="submit" disabled={submitPayment.isPending}>Record for approval</Button>
      </form>}
  </details>;
}
