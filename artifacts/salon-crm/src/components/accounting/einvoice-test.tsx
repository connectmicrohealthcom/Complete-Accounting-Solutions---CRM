import { useRef, useState, type FormEvent } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";

type Attempt = {
  id: number;
  status: "accepted" | "rejected";
  message: string;
  reference: string;
  payload: { number: string; originalInvoiceNumber: string | null; gross: string; net: string; vat: string };
};
type Credit = { id: number; amount: string; status: string; purpose: string };

export function EInvoiceTest({ id, request }: {
  id: number;
  request: <T>(url: string, options?: RequestInit) => Promise<T>;
}) {
  const [open, setOpen] = useState(false);
  const client = useQueryClient();
  const retry = useRef<{ data: string; key: string } | null>(null);
  const url = `/api/accounting/einvoice-test/documents/${id}`;
  const key = ["accounting", "einvoice-test", id] as const;
  const history = useQuery({ queryKey: key, queryFn: () => request<Attempt[]>(url), enabled: open });
  const credits = useQuery({
    queryKey: ["accounting", "document-credits", id],
    queryFn: () => request<Credit[]>(`/api/accounting/document-drafts/${id}/credits`),
    enabled: open,
  });
  const send = useMutation({
    mutationFn: (body: object) => request<Attempt>(url, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
    }),
    onSuccess: async () => {
      retry.current = null;
      await client.invalidateQueries({ queryKey: key });
    },
  });
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    const payload = { creditId: Number(fields.get("creditId")) || null, outcome: fields.get("outcome") };
    const data = JSON.stringify(payload);
    if (retry.current?.data !== data) retry.current = { data, key: crypto.randomUUID() };
    send.mutate({ ...payload, requestKey: retry.current.key });
  }
  const selectClass = "h-10 w-full rounded-md border border-input bg-background px-3 text-sm";
  return <details className="w-full space-y-2 border-t pt-3" onToggle={(event) => setOpen(event.currentTarget.open)}>
    <summary className="cursor-pointer text-sm font-medium">E-invoice test</summary>
    <p className="text-sm text-muted-foreground">Uses a test provider and sample business identities. Submit the invoice before testing a linked credit note.</p>
    <form onSubmit={submit} className="space-y-3">
      <fieldset className="grid gap-2 sm:grid-cols-2" disabled={send.isPending}>
        <label className="space-y-1 text-sm">Test document
          <select name="creditId" className={selectClass}>
            <option value="">Original invoice</option>
            {credits.data?.filter((credit) => credit.purpose === "credit" && credit.status === "posted").map((credit) =>
              <option key={credit.id} value={credit.id}>Credit #{credit.id} · AED {credit.amount}</option>)}
          </select>
        </label>
        <label className="space-y-1 text-sm">Provider response
          <select name="outcome" className={selectClass}>
            <option value="accept">Acceptance</option><option value="reject">Rejection</option>
          </select>
        </label>
      </fieldset>
      <Button type="submit" disabled={send.isPending}>Run test</Button>
      {send.error && <p role="alert" className="text-sm text-destructive">{send.error.message}</p>}
      {send.data && <p role="status" className="text-sm">{send.data.message}</p>}
    </form>
    {history.isLoading && <p role="status" className="text-sm">Loading test submissions…</p>}
    {(history.error || credits.error) && <p role="alert" className="text-sm text-destructive">{(history.error ?? credits.error)?.message}</p>}
    {history.data?.map((attempt) => <div key={attempt.id} className="space-y-1 rounded-lg border p-3 text-sm">
      <p className="font-medium">{attempt.payload.number} · {attempt.status}{attempt.payload.originalInvoiceNumber && ` · Original ${attempt.payload.originalInvoiceNumber}`}</p>
      <p>Net AED {attempt.payload.net} · VAT AED {attempt.payload.vat} · Total AED {attempt.payload.gross}</p>
      <p className="break-all text-muted-foreground">{attempt.reference}</p>
    </div>)}
  </details>;
}
