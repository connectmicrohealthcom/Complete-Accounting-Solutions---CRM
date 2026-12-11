import { useState, type FormEvent } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { Input } from "@/components/ui/input";

type Receipt = { id: number; date: string; description: string; amount: string };
type Preview = { receipts: Receipt[]; issues: Array<{ row: number; message: string }>; gross: string; difference: string; exact: boolean };
type Settlement = { receipts: Receipt[]; postingId: number | null };

export function CardPayout({ deposit, accounts, request, onLedgerChange }: {
  deposit: { id: number; amount: string; reconciliationStatus: string };
  accounts: Array<{ id: number; name: string; code: string; type: string; isActive: boolean }>;
  request: <T>(url: string, options?: RequestInit) => Promise<T>;
  onLedgerChange: () => Promise<void>;
}) {
  const client = useQueryClient();
  const [open, setOpen] = useState(false);
  const [selected, setSelected] = useState<number[]>([]);
  const [statement, setStatement] = useState("");
  const [fee, setFee] = useState("0.00");
  const [confirming, setConfirming] = useState(false);
  const url = `/api/accounting/bank-transactions/${deposit.id}/card-settlement`;
  const key = ["accounting", "bank-reconciliation", "card-settlement", deposit.id] as const;
  const data = useQuery({ queryKey: key, queryFn: () => request<Settlement>(url), enabled: open });
  const unmatched = deposit.reconciliationStatus === "unreconciled";
  const preview = useMutation({
    mutationFn: (body: { statement: string; feeAmount: string }) => request<Preview>(`${url}/preview`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
    }),
    onSuccess: (result) => setSelected(result.exact ? result.receipts.map((row) => row.id) : []),
  });
  const receipts = [...new Map([...(data.data?.receipts ?? []), ...(preview.data?.receipts ?? [])]
    .map((receipt) => [receipt.id, receipt])).values()];
  const selectedGross = receipts.filter((row) => selected.includes(row.id))
    .reduce((sum, row) => sum + Number(row.amount), 0);
  async function refresh() {
    setSelected([]);
    preview.reset();
    setConfirming(false);
    await Promise.all([
      client.invalidateQueries({ queryKey: ["accounting", "bank-reconciliation"] }),
      client.invalidateQueries({ queryKey: ["accounting", "statements"] }),
      onLedgerChange(),
    ]);
  }
  const post = useMutation({
    mutationFn: (body: object) => request(url, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
    }),
    onSuccess: refresh,
  });
  const reverse = useMutation({
    mutationFn: (id: number) => request(`/api/accounting/journals/${id}/reverse`, { method: "POST" }),
    onSuccess: refresh,
  });
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const values = new FormData(event.currentTarget);
    post.mutate({ receiptIds: selected, feeAmount: fee, feeAccountId: Number(values.get("feeAccountId")), confirmed: values.get("confirmed") === "on" });
  }
  return <details className="space-y-2 border-t pt-2" onToggle={(event) => setOpen(event.currentTarget.open)}>
    <summary className="cursor-pointer text-sm font-medium">Card payout</summary>
    {data.isLoading && <p role="status" className="text-sm">Loading receipts awaiting settlement…</p>}
    {data.error && <p role="alert" className="text-sm text-destructive">{data.error.message}</p>}
    {data.data?.postingId && <div className="space-y-2">
      <p className="text-sm">Card payout posted in journal #{data.data.postingId}.</p>
      {unmatched && (confirming
        ? <div className="flex gap-2">
          <Button variant="outline" disabled={reverse.isPending} onClick={() => reverse.mutate(data.data!.postingId!)}>Confirm payout reversal</Button>
          <Button variant="ghost" disabled={reverse.isPending} onClick={() => setConfirming(false)}>Cancel</Button>
        </div>
        : <Button variant="outline" disabled={reverse.isPending} onClick={() => setConfirming(true)}>Reverse card payout</Button>)}
      {reverse.error && <p role="alert" className="text-sm text-destructive">{reverse.error.message}</p>}
    </div>}
    {unmatched && data.isSuccess && data.data.postingId === null && (data.data.receipts.length === 0
      ? <p className="text-sm text-muted-foreground">No eligible card receipts are awaiting settlement.</p>
      : <form className="space-y-3" onSubmit={submit}>
        <p className="text-sm text-muted-foreground">Select the receipts listed on the processor statement. The total less any fee must equal this bank deposit.</p>
        <fieldset className="space-y-2" disabled={post.isPending}>
          <details className="space-y-2 rounded-lg border p-3">
            <summary className="cursor-pointer text-sm font-medium">Check a receipt list</summary>
            <label className="block space-y-1 text-sm">Receipt list
              <Textarea value={statement} disabled={preview.isPending} rows={4}
                placeholder={"receipt_id,amount\n123,25.00"} onChange={(event) => { setStatement(event.target.value); preview.reset(); setSelected([]); }} />
            </label>
            <Button type="button" variant="outline" disabled={preview.isPending || !statement.trim() || !fee.trim()}
              onClick={() => preview.mutate({ statement, feeAmount: fee })}>Check list against deposit</Button>
            {preview.error && <p role="alert" className="text-sm text-destructive">{preview.error.message}</p>}
            {preview.data && <div role="status" className="space-y-1 text-sm">
              <p>{preview.data.exact ? "Exact match. Review the selected receipts before confirming." : `Difference on matched amounts: AED ${preview.data.difference}.`}</p>
              {preview.data.issues.map((issue) => <p key={issue.row}>Row {issue.row} · {issue.message}</p>)}
            </div>}
          </details>
          <div className="max-h-64 space-y-2 overflow-auto rounded-lg border p-3">
            {receipts.map((row) => <label className="flex items-start gap-2 text-sm" key={row.id}>
              <input type="checkbox" checked={selected.includes(row.id)} onChange={(event) =>
                setSelected((ids) => event.target.checked ? [...ids, row.id] : ids.filter((id) => id !== row.id))} />
              <span>Receipt #{row.id} · {row.date} · {row.description} · AED {row.amount}</span>
            </label>)}
          </div>
          <p className="text-sm">Selected AED {selectedGross.toFixed(2)} · Bank deposit AED {deposit.amount}</p>
          <div className="grid gap-2 sm:grid-cols-2">
            <label className="space-y-1 text-sm">Processor fee (AED)
              <Input inputMode="decimal" pattern="[0-9]+([.][0-9]{1,2})?" value={fee} required disabled={preview.isPending} onChange={(event) => { setFee(event.target.value); if (preview.data?.exact) setSelected([]); preview.reset(); }} />
            </label>
            {Number(fee) > 0 && <label className="space-y-1 text-sm">Fee expense account
              <select name="feeAccountId" required defaultValue="" className="h-10 w-full rounded-md border border-input bg-background px-3">
                <option value="">Choose an expense account</option>
                {accounts.filter((account) => account.type === "expense" && account.isActive)
                  .map((account) => <option key={account.id} value={account.id}>{account.code} · {account.name}</option>)}
              </select>
            </label>}
          </div>
          <label className="flex items-center gap-2 text-sm"><input type="checkbox" name="confirmed" required /> The processor statement confirms this payout and fee.</label>
        </fieldset>
        {post.error && <p role="alert" className="text-sm text-destructive">{post.error.message}</p>}
        <Button type="submit" disabled={!selected.length || post.isPending || preview.isPending}>Confirm card payout</Button>
      </form>)}
  </details>;
}
