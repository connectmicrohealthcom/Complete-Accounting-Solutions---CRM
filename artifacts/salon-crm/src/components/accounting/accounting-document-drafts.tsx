import { useRef, useState, type FormEvent } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { DocumentCredits } from "./document-credits";

type Kind = "customer_invoice" | "supplier_bill";
type Line = { description: string; amount: string };
type Draft = {
  id: number;
  version: number;
  kind: Kind;
  heading: string;
  partyName: string;
  reference: string | null;
  documentDate: string;
  dueDate: string | null;
  lines: Line[];
  subtotal: string;
  taxCodeId: number | null;
  taxMode: "exclusive" | "inclusive";
  roundVat: boolean;
  journalEntryId: number | null;
  totals: { net: string; vat: string; total: string; requiresRounding: boolean } | null;
};

type Account = { id: number; name: string; code: string; type: string; isActive: boolean };
type TaxCode = { id: number; name: string; rate: string; isActive: boolean };
const taxRoute = "/api/accounting/tax-codes";
const taxKey = ["accounting", "tax-codes"] as const;
const jsonHeaders = { "Content-Type": "application/json" };
const route = "/api/accounting/document-drafts";
const cacheKey = ["accounting", "document-drafts"] as const;
const labels = { customer_invoice: "Customer invoice", supplier_bill: "Supplier bill" };
const blankLine = { description: "", amount: "" };

export function AccountingDocumentDrafts({
  request, accounts, canPost, canCredit, canReverse, canWriteOff, canManageVat, onLedgerChange,
}: {
  request: <T>(url: string, options?: RequestInit) => Promise<T>;
  accounts: Account[];
  canPost: boolean;
  canCredit: boolean;
  canReverse: boolean;
  canWriteOff: boolean;
  canManageVat: boolean;
  onLedgerChange: () => Promise<void>;
}) {
  const client = useQueryClient();
  const query = useQuery({ queryKey: cacheKey, queryFn: () => request<Draft[]>(route) });
  const taxQuery = useQuery({ queryKey: taxKey, queryFn: () => request<TaxCode[]>(taxRoute) });
  const addTax = useMutation({
    mutationFn: (fields: Record<string, FormDataEntryValue>) => request<TaxCode>(taxRoute, {
      method: "POST", headers: jsonHeaders,
      body: JSON.stringify({ ...fields, outputAccountId: Number(fields.outputAccountId), inputAccountId: Number(fields.inputAccountId) }),
    }),
    onSuccess: () => client.invalidateQueries({ queryKey: taxKey }),
  });
  const [editing, setEditing] = useState<Draft | null>(null);
  const [kind, setKind] = useState<Kind>("customer_invoice");
  const [lines, setLines] = useState<Line[]>([blankLine]);
  const [posting, setPosting] = useState<Draft | null>(null);
  const post = useMutation({
    mutationFn: ({ draft, ledgerAccountId }: { draft: Draft; ledgerAccountId: number }) =>
      request<Draft>(`${route}/${draft.id}/post`, { method: "POST", headers: jsonHeaders, body: JSON.stringify({ ledgerAccountId, version: draft.version }) }),
    onSuccess: async (posted) => {
      setPosting(null);
      if (editing?.id === posted.id) { save.reset(); load(null); }
      await Promise.all([
        client.invalidateQueries({ queryKey: cacheKey }),
        client.invalidateQueries({ queryKey: ["accounting", "payments"] }),
        onLedgerChange(),
      ]);
    },
  });
  const requestKey = useRef<string | null>(null);
  const save = useMutation({
    mutationFn: (payload: object) => request<Draft>(editing ? `${route}/${editing.id}` : route, {
      method: editing ? "PUT" : "POST",
      headers: jsonHeaders,
      body: JSON.stringify(payload),
    }),
    onSuccess: async (draft) => {
      load(draft);
      await client.invalidateQueries({ queryKey: cacheKey });
    },
  });

  function load(draft: Draft | null) {
    setEditing(draft);
    setKind(draft?.kind ?? "customer_invoice");
    setLines(draft?.lines ?? [blankLine]);
    requestKey.current = null;
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = Object.fromEntries(new FormData(event.currentTarget));
    requestKey.current ??= crypto.randomUUID();
    save.mutate({ ...fields, taxCodeId: Number(fields.taxCodeId) || null, roundVat: fields.roundVat === "on", kind, lines, version: editing?.version, requestKey: requestKey.current });
  }

  function changeLine(index: number, field: keyof Line, value: string) {
    setLines((current) => current.map((line, currentIndex) =>
      currentIndex === index ? { ...line, [field]: value } : line));
  }

  const selectClass = "h-10 w-full rounded-md border border-input bg-background px-3 text-sm";

  return (
    <section className="space-y-5" aria-label="Accounting document drafts">
      <form key={editing ? `${editing.id}-${editing.version}` : "new"} onSubmit={submit} className="space-y-4 rounded-xl border p-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h2 className="font-semibold">{editing ? `Edit draft #${editing.id}` : "New customer invoice or supplier bill"}</h2>
            <p className="text-sm text-muted-foreground">Save a draft to review the net amount, VAT and total before posting.</p>
          </div>
          {editing && <Button type="button" variant="outline" disabled={save.isPending} onClick={() => { save.reset(); load(null); }}>New draft</Button>}
        </div>
        <fieldset disabled={save.isPending} className="space-y-4">
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1">
              <Label htmlFor="document-kind">Document type</Label>
              <select id="document-kind" className={selectClass} value={kind} onChange={(e) => setKind(e.target.value === "supplier_bill" ? "supplier_bill" : "customer_invoice")}>
                <option value="customer_invoice">Customer invoice</option>
                <option value="supplier_bill">Supplier bill</option>
              </select>
            </div>
            <div className="space-y-1">
              <Label htmlFor="document-heading">Heading</Label>
              <Input id="document-heading" name="heading" placeholder={labels[kind]} defaultValue={editing?.heading} required maxLength={80} />
            </div>
            <div className="space-y-1">
              <Label htmlFor="document-party">{kind === "supplier_bill" ? "Supplier" : "Customer"} name</Label>
              <Input id="document-party" name="partyName" defaultValue={editing?.partyName} required maxLength={160} />
            </div>
            <div className="space-y-1">
              <Label htmlFor="document-reference">Reference (optional)</Label>
              <Input id="document-reference" name="reference" defaultValue={editing?.reference ?? ""} maxLength={100} />
            </div>
            <div className="space-y-1">
              <Label htmlFor="document-date">Document date</Label>
              <Input id="document-date" name="documentDate" type="date" defaultValue={editing?.documentDate} required />
            </div>
            <div className="space-y-1">
              <Label htmlFor="document-due">Due date (optional)</Label>
              <Input id="document-due" name="dueDate" type="date" defaultValue={editing?.dueDate ?? ""} />
            </div>
          </div>
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1">
              <Label htmlFor="document-vat">VAT</Label>
              <select id="document-vat" name="taxCodeId" className={selectClass} disabled={taxQuery.isError} defaultValue={editing?.taxCodeId ?? ""}>
                <option value="">No VAT</option>
                {taxQuery.data?.filter((code) => code.isActive).map((code) =>
                  <option key={code.id} value={code.id}>{code.name} ({Number(code.rate)}%)</option>)}
              </select>
              {taxQuery.isError && <p role="alert" className="text-sm text-destructive">{taxQuery.error.message}</p>}
            </div>
            <div className="space-y-1">
              <Label htmlFor="document-vat-mode">Amounts entered</Label>
              <select id="document-vat-mode" name="taxMode" className={selectClass} defaultValue={editing?.taxMode ?? "exclusive"}>
                <option value="exclusive">Exclude VAT</option>
                <option value="inclusive">Include VAT</option>
              </select>
            </div>
            <label className="flex items-center gap-2 text-sm">
              <input name="roundVat" type="checkbox" defaultChecked={editing?.roundVat ?? false} /> Round VAT to the nearest fils per line
            </label>
          </div>
          {lines.map((line, index) => <fieldset key={index} className="grid items-end gap-2 rounded-lg border p-3 sm:grid-cols-[minmax(0,1fr)_9rem_auto]">
            <legend className="px-1 text-sm text-muted-foreground">Line {index + 1}</legend>
            <div className="space-y-1">
              <Label htmlFor={`document-line-${index}`}>Description</Label>
              <Input id={`document-line-${index}`} value={line.description} maxLength={240} required onChange={(e) => changeLine(index, "description", e.target.value)} />
            </div>
            <div className="space-y-1">
              <Label htmlFor={`document-amount-${index}`}>Amount (AED)</Label>
              <Input id={`document-amount-${index}`} inputMode="decimal" pattern="[0-9]+([.][0-9]{1,2})?" value={line.amount} required onChange={(e) => changeLine(index, "amount", e.target.value)} />
            </div>
            <Button type="button" variant="ghost" disabled={lines.length === 1} aria-label={`Remove line ${index + 1}`} onClick={() => setLines((current) => current.filter((_, i) => i !== index))}>Remove</Button>
          </fieldset>)}
          <Button type="button" variant="outline" disabled={lines.length >= 50} onClick={() => setLines((current) => [...current, blankLine])}>Add line</Button>
        </fieldset>
        {save.error && <p role="alert" className="text-sm text-destructive">{save.error.message}</p>}
        {save.isSuccess && <p role="status" className="text-sm">Draft saved. Net AED {save.data.totals?.net ?? save.data.subtotal} · VAT AED {save.data.totals?.vat ?? "0.00"} · Total AED {save.data.totals?.total ?? save.data.subtotal}.</p>}
        <Button type="submit" disabled={save.isPending || !taxQuery.isSuccess}>{save.isPending ? "Saving…" : "Save draft"}</Button>
      </form>
      <div className="space-y-3">
        <h2 className="font-semibold">Accounting documents</h2>
        {post.isSuccess && <p role="status" className="text-sm">Journal #{post.data.journalEntryId} posted. The balance is available in Payments.</p>}
        {query.isPending && <p role="status" className="text-sm">Loading drafts…</p>}
        {query.error && <p role="alert" className="text-sm text-destructive">{query.error.message}</p>}
        {query.data?.length === 0 && <p className="text-sm text-muted-foreground">No invoice or bill drafts yet.</p>}
        {query.data?.map((draft) => <div key={draft.id} className="flex flex-wrap items-center justify-between gap-3 rounded-xl border p-4">
          <div className="min-w-0">
            <p className="break-words font-medium">{draft.heading} · {draft.partyName}</p>
            <p className="text-sm text-muted-foreground">{labels[draft.kind]} · {draft.documentDate} · AED {draft.totals?.total ?? draft.subtotal}{draft.journalEntryId ? ` · Journal #${draft.journalEntryId}` : " · Draft"}</p>
          </div>
          {!draft.journalEntryId && <div className="flex flex-wrap gap-2">
            <Button type="button" variant="outline" disabled={save.isPending || post.isPending} onClick={() => { save.reset(); load(draft); }}>Edit draft #{draft.id}</Button>
            {canPost && <Button type="button" variant="outline" disabled={save.isPending || post.isPending} onClick={() => { post.reset(); setPosting(draft); }}>Review posting</Button>}
          </div>}
          {draft.journalEntryId && <DocumentCredits id={draft.id} date={draft.documentDate} canPost={canCredit} canReverse={canReverse} canWriteOff={canWriteOff && draft.kind === "customer_invoice"} accounts={accounts} request={request} onLedgerChange={onLedgerChange} />}
          {posting?.id === draft.id && <form className="w-full space-y-3 border-t pt-3" onSubmit={(event) => {
            event.preventDefault();
            post.mutate({ draft, ledgerAccountId: Number(new FormData(event.currentTarget).get("ledgerAccountId")) });
          }}>
            <p className="text-sm">Posting records AED {draft.totals?.total ?? draft.subtotal} due from this document in the ledger.</p>
            <Label htmlFor="document-ledger-account">{draft.kind === "customer_invoice" ? "Revenue account" : "Expense account"}</Label>
            <select id="document-ledger-account" name="ledgerAccountId" className={selectClass} required defaultValue="">
              <option value="">Select an account</option>
              {accounts.filter((account) => account.isActive && account.type === (draft.kind === "customer_invoice" ? "revenue" : "expense")).map((account) =>
                <option value={account.id} key={account.id}>{account.code} · {account.name}</option>)}
            </select>
            {post.error && <p role="alert" className="text-sm text-destructive">{post.error.message}</p>}
            <div className="flex gap-2">
              <Button disabled={post.isPending} type="submit">Post to ledger</Button>
              <Button disabled={post.isPending} type="button" variant="outline" onClick={() => setPosting(null)}>Cancel</Button>
            </div>
          </form>}
        </div>)}
      </div>
      {canManageVat && <details className="rounded-xl border p-4">
        <summary className="cursor-pointer font-semibold">Configure VAT codes</summary>
        <form className="mt-4 grid gap-3 sm:grid-cols-2" onSubmit={(event) => {
          event.preventDefault();
          const form = event.currentTarget;
          addTax.mutate(Object.fromEntries(new FormData(form)), { onSuccess: () => form.reset() });
        }}>
          <label className="space-y-1 text-sm">Code<Input name="code" required pattern="[A-Z0-9_]{1,20}" maxLength={20} /></label>
          <label className="space-y-1 text-sm">Name<Input name="name" required maxLength={80} /></label>
          <label className="space-y-1 text-sm">VAT rate (%)<Input name="rate" type="number" required min="0" max="100" step="0.0001" /></label>
          {(["input", "output"] as const).map((side) => <label className="space-y-1 text-sm" key={side}>
            {side === "input" ? "Input VAT account" : "Output VAT account"}
            <select name={`${side}AccountId`} className={selectClass} required defaultValue="">
              <option value="">Select an account</option>
              {accounts.filter((account) => account.isActive && account.type === (side === "input" ? "asset" : "liability") &&
                account.code !== (side === "input" ? "1100" : "2000")).map((account) =>
                <option key={account.id} value={account.id}>{account.code} · {account.name}</option>)}
            </select>
          </label>)}
          {addTax.error && <p role="alert" className="text-sm text-destructive sm:col-span-2">{addTax.error.message}</p>}
          {addTax.isSuccess && <p role="status" className="text-sm sm:col-span-2">VAT code saved.</p>}
          <Button className="justify-self-start" type="submit" disabled={addTax.isPending}>Add VAT code</Button>
        </form>
      </details>}
    </section>
  );
}
