import { useRef, useState, type FormEvent } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";

type Credit = { id: number; purpose: "credit" | "write_off" | "prepaid_application"; amount: string; vat: string; reason: string; date: string; journalEntryId: number; status: string };
const today = () => new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Dubai" }).format(new Date());

export function DocumentCredits({ id, date, canPost, canReverse, canWriteOff, accounts, request, onLedgerChange }: {
  id: number; date: string; canPost: boolean; canReverse: boolean; canWriteOff: boolean;
  accounts: Array<{ id: number; code: string; name: string; type: string; isActive: boolean }>;
  request: <T>(path: string, options?: RequestInit) => Promise<T>;
  onLedgerChange: () => Promise<void>;
}) {
  const client = useQueryClient();
  const [open, setOpen] = useState(false);
  const [formKey, setFormKey] = useState(0);
  const [purpose, setPurpose] = useState(canPost ? "credit" : "write_off");
  const [reverseId, setReverseId] = useState<number | null>(null);
  const key = ["accounting", "document-credits", id] as const;
  const url = `/api/accounting/document-drafts/${id}/credits`;
  const submission = useRef<{ fields: string; key: string } | null>(null);
  const credits = useQuery({ queryKey: key, queryFn: () => request<Credit[]>(url), enabled: open });
  async function refresh() {
    await Promise.all([
      client.invalidateQueries({ queryKey: key }),
      client.invalidateQueries({ queryKey: ["accounting", "payments"] }),
      client.invalidateQueries({ queryKey: ["accounting", "statements"] }),
      onLedgerChange(),
    ]);
  }
  const post = useMutation({
    mutationFn: (body: object) => request<Credit>(url, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
    }),
    onSuccess: async () => {
      submission.current = null;
      setFormKey((key) => key + 1);
      await refresh();
    },
  });
  const reverse = useMutation({
    mutationFn: (journal: number) => request(`/api/accounting/journals/${journal}/reverse`, { method: "POST" }),
    onSuccess: async () => { setReverseId(null); await refresh(); },
  });

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const values = Object.fromEntries(new FormData(event.currentTarget));
    const payload = { ...values, purpose, expenseAccountId: Number(values.expenseAccountId) };
    const fields = JSON.stringify(payload);
    if (submission.current?.fields !== fields) submission.current = { fields, key: crypto.randomUUID() };
    post.mutate({ ...payload, requestKey: submission.current.key });
  }

  return <details className="w-full border-t pt-3" onToggle={(event) => setOpen(event.currentTarget.open)}>
    <summary className="cursor-pointer text-sm font-medium">Credits and write-offs</summary>
    <div className="mt-3 space-y-3">
      {credits.isLoading && <p role="status" className="text-sm">Loading credits…</p>}
      {credits.error && <p role="alert" className="text-sm text-destructive">{credits.error.message}</p>}
      {credits.data?.length === 0 && <p className="text-sm text-muted-foreground">No credits or write-offs recorded.</p>}
      {credits.data?.map((credit) => <div key={credit.id} className="flex flex-wrap items-start justify-between gap-2 rounded-lg border p-3 text-sm">
        <div>
          <p>{credit.purpose === "write_off" ? "Write-off" : credit.purpose === "prepaid_application" ? "Deposit applied" : "Credit"} · AED {credit.amount} · VAT AED {credit.vat} · {credit.date}{credit.status === "reversed" && " · Reversed"}</p>
          <p className="text-muted-foreground">{credit.reason} · Journal #{credit.journalEntryId}</p>
        </div>
        {canReverse && credit.purpose !== "prepaid_application" && credit.status === "posted" && (reverseId === credit.id
          ? <div className="flex gap-2">
              <Button size="sm" variant="outline" disabled={reverse.isPending} onClick={() => reverse.mutate(credit.journalEntryId)}>Confirm reversal</Button>
              <Button size="sm" variant="ghost" disabled={reverse.isPending} onClick={() => setReverseId(null)}>Cancel</Button>
            </div>
          : <Button size="sm" variant="outline" disabled={reverse.isPending} onClick={() => { reverse.reset(); setReverseId(credit.id); }}>Reverse</Button>)}
      </div>)}
      {reverse.error && <p role="alert" className="text-sm text-destructive">{reverse.error.message}</p>}
      {(canPost || canWriteOff) && <form key={formKey} className="space-y-2" onSubmit={submit}>
        <p className="text-sm text-muted-foreground">{purpose === "write_off"
          ? "Record an approved amount the business no longer expects to collect. This entry records a bad-debt expense and leaves VAT as posted."
          : "Apply a credit to the unpaid balance. CAS calculates the VAT share from the original posting. Refunds are handled separately."}</p>
        <fieldset disabled={post.isPending} className="grid gap-2 sm:grid-cols-2">
          {canPost && canWriteOff && <label className="space-y-1 text-sm">Adjustment type
            <select className="h-10 w-full rounded-md border border-input bg-background px-3" value={purpose} onChange={(event) => setPurpose(event.target.value)}>
              <option value="credit">Credit</option><option value="write_off">Write-off</option>
            </select>
          </label>}
          {purpose === "write_off" && <label className="space-y-1 text-sm">Bad-debt expense account
            <select name="expenseAccountId" required defaultValue="" className="h-10 w-full rounded-md border border-input bg-background px-3">
              <option value="">Choose an expense account</option>
              {accounts.filter((account) => account.type === "expense" && account.isActive).map((account) =>
                <option key={account.id} value={account.id}>{account.code} · {account.name}</option>)}
            </select>
          </label>}
          <label className="space-y-1 text-sm">Amount (AED)<Input name="amount" inputMode="decimal" required pattern="[0-9]+([.][0-9]{1,2})?" /></label>
          <label className="space-y-1 text-sm">Posting date<Input name="date" type="date" defaultValue={today()} min={date} max={today()} required /></label>
          <label className="space-y-1 text-sm sm:col-span-2">Reason<Input name="reason" required maxLength={240} /></label>
        </fieldset>
        <Button type="submit" disabled={post.isPending}>{purpose === "write_off" ? "Post write-off" : "Post credit"}</Button>
        {post.error && <p role="alert" className="text-sm text-destructive">{post.error.message}</p>}
        {post.isSuccess && <p role="status" className="text-sm">Adjustment posted to journal #{post.data.journalEntryId}.</p>}
      </form>}
    </div>
  </details>;
}
