import { useRef, useState, type FormEvent } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";

type Refund = {
  id: number; amount: string; date: string; reason: string; reference: string | null; journalEntryId: number; status: string;
};
const today = () => new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Dubai" }).format(new Date());

export function PaymentRefunds({ payment, accounts, canApprove, request, onLedgerChange }: {
  payment: { id: number; paymentDate: string; status: string };
  accounts: Array<{ id: number; code: string; name: string }>;
  canApprove: boolean;
  request: <T>(url: string, options?: RequestInit) => Promise<T>;
  onLedgerChange: () => void;
}) {
  const client = useQueryClient();
  const [open, setOpen] = useState(false);
  const [formKey, setFormKey] = useState(0);
  const [reversing, setReversing] = useState<number | null>(null);
  const last = useRef<{ fields: string; key: string } | null>(null);
  const key = ["accounting", "payment-refunds", payment.id] as const;
  const url = `/api/accounting/payments/${payment.id}/refunds`;
  const refunds = useQuery({ queryKey: key, queryFn: () => request<Refund[]>(url), enabled: open });
  async function refresh() {
    await Promise.all([
      client.invalidateQueries({ queryKey: key }),
      client.invalidateQueries({ queryKey: ["accounting", "payments"] }),
      client.invalidateQueries({ queryKey: ["accounting", "statements"] }),
    ]);
    onLedgerChange();
  }
  const post = useMutation({
    mutationFn: (body: object) => request<Refund>(url, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
    }),
    onSuccess: async () => {
      last.current = null;
      setFormKey((key) => key + 1);
      await refresh();
    },
  });
  const reversal = useMutation({
    mutationFn: (id: number) => request(`/api/accounting/journals/${id}/reverse`, { method: "POST" }),
    onSuccess: async () => { setReversing(null); await refresh(); },
  });
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const values = Object.fromEntries(new FormData(event.currentTarget));
    const fields = JSON.stringify(values);
    if (last.current?.fields !== fields) last.current = { fields, key: crypto.randomUUID() };
    post.mutate({ ...values, fundsAccountId: Number(values.fundsAccountId), requestKey: last.current.key });
  }

  return <details className="w-full space-y-2 border-t pt-3" onToggle={(event) => setOpen(event.currentTarget.open)}>
    <summary className="cursor-pointer text-sm font-medium">Refunds</summary>
    {refunds.isLoading && <p role="status" className="text-sm">Loading refunds…</p>}
    {refunds.error && <p role="alert" className="text-sm text-destructive">{refunds.error.message}</p>}
    {refunds.data?.length === 0 && <p className="text-sm text-muted-foreground">No refunds recorded.</p>}
    {refunds.data?.map((refund) => <div key={refund.id} className="flex flex-wrap items-center justify-between gap-2 rounded-lg border p-3 text-sm">
      <div>
        <p>AED {refund.amount} · {refund.date} · Journal #{refund.journalEntryId}{refund.status === "reversed" && " · Reversed"}</p>
        <p className="text-muted-foreground">{refund.reason}{refund.reference && ` · ${refund.reference}`}</p>
      </div>
      {canApprove && refund.status === "posted" && (reversing === refund.id
        ? <div className="flex gap-2">
          <Button type="button" size="sm" variant="outline" disabled={reversal.isPending} onClick={() => reversal.mutate(refund.journalEntryId)}>Confirm reversal</Button>
          <Button type="button" size="sm" variant="ghost" disabled={reversal.isPending} onClick={() => setReversing(null)}>Cancel</Button>
        </div>
        : <Button type="button" size="sm" variant="outline" disabled={reversal.isPending} onClick={() => { reversal.reset(); setReversing(refund.id); }}>Reverse refund</Button>)}
    </div>)}
    {reversal.error && <p role="alert" className="text-sm text-destructive">{reversal.error.message}</p>}
    {open && canApprove && payment.status === "approved" && <form key={formKey} className="space-y-2" onSubmit={submit}>
      <p className="text-sm text-muted-foreground">Record money already returned through cash or bank. The original amount becomes due again by the amount refunded. Use a linked document credit if the amount owed should be reduced.</p>
      <fieldset className="grid gap-2 sm:grid-cols-2" disabled={post.isPending}>
        <label className="space-y-1 text-sm">Refund amount (AED)<Input name="amount" inputMode="decimal" required pattern="[0-9]+([.][0-9]{1,2})?" /></label>
        <label className="space-y-1 text-sm">Refund date<Input name="date" type="date" defaultValue={today()} min={payment.paymentDate} max={today()} required /></label>
        <label className="space-y-1 text-sm">Cash or bank account
          <select name="fundsAccountId" required defaultValue="" className="h-10 w-full rounded-md border border-input bg-background px-3">
            <option value="">Choose account</option>
            {accounts.filter((account) => account.code !== "1010").map((account) => <option key={account.id} value={account.id}>{account.code} · {account.name}</option>)}
          </select>
        </label>
        <label className="space-y-1 text-sm">Refund reference (optional)<Input name="reference" maxLength={120} /></label>
        <label className="space-y-1 text-sm sm:col-span-2">Reason<Input name="reason" maxLength={240} required /></label>
      </fieldset>
      <Button type="submit" disabled={post.isPending}>Record refund</Button>
      {post.error && <p role="alert" className="text-sm text-destructive">{post.error.message}</p>}
      {post.isSuccess && <p role="status" className="text-sm">Refund recorded in journal #{post.data.journalEntryId}.</p>}
    </form>}
  </details>;
}
