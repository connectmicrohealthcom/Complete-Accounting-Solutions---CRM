import { useRef, useState, type FormEvent } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";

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
};

const route = "/api/accounting/document-drafts";
const cacheKey = ["accounting", "document-drafts"] as const;
const labels = { customer_invoice: "Customer invoice", supplier_bill: "Supplier bill" };
const blankLine = { description: "", amount: "" };

export function AccountingDocumentDrafts({
  request,
}: {
  request: <T>(url: string, options?: RequestInit) => Promise<T>;
}) {
  const client = useQueryClient();
  const query = useQuery({ queryKey: cacheKey, queryFn: () => request<Draft[]>(route) });
  const [editing, setEditing] = useState<Draft | null>(null);
  const [kind, setKind] = useState<Kind>("customer_invoice");
  const [lines, setLines] = useState<Line[]>([blankLine]);
  const requestKey = useRef<string | null>(null);
  const save = useMutation({
    mutationFn: (payload: object) => request<Draft>(editing ? `${route}/${editing.id}` : route, {
      method: editing ? "PUT" : "POST",
      headers: { "Content-Type": "application/json" },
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
    save.mutate({ ...fields, kind, lines, version: editing?.version, requestKey: requestKey.current });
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
            <p className="text-sm text-muted-foreground">Save details for review. The draft subtotal excludes VAT.</p>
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
        {save.isSuccess && <p role="status" className="text-sm">Draft saved. Subtotal AED {save.data.subtotal}.</p>}
        <Button type="submit" disabled={save.isPending}>{save.isPending ? "Saving…" : "Save draft"}</Button>
      </form>
      <div className="space-y-3">
        <h2 className="font-semibold">Saved drafts</h2>
        {query.isPending && <p role="status" className="text-sm">Loading drafts…</p>}
        {query.error && <p role="alert" className="text-sm text-destructive">{query.error.message}</p>}
        {query.data?.length === 0 && <p className="text-sm text-muted-foreground">No invoice or bill drafts yet.</p>}
        {query.data?.map((draft) => <div key={draft.id} className="flex flex-wrap items-center justify-between gap-3 rounded-xl border p-4">
          <div className="min-w-0">
            <p className="break-words font-medium">{draft.heading} · {draft.partyName}</p>
            <p className="text-sm text-muted-foreground">{labels[draft.kind]} · {draft.documentDate} · AED {draft.subtotal}</p>
          </div>
          <Button type="button" variant="outline" disabled={save.isPending} onClick={() => { save.reset(); load(draft); }}>Edit draft #{draft.id}</Button>
        </div>)}
      </div>
    </section>
  );
}
