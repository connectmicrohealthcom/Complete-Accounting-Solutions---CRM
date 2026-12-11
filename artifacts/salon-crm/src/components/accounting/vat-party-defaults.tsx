import { useRef, useState, type FormEvent } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";

export type VatDefaults = { taxCodeId: number | null; taxMode: "exclusive" | "inclusive"; roundVat: boolean };
export type VatParty = { id: number; name: string; type: "customer" | "vendor"; preset: VatDefaults | null };
type TaxCode = { id: number; name: string; rate: string; isActive: boolean };

export const vatPartyRoute = "/api/accounting/vat-parties";
export const vatPartyKey = ["accounting", "vat-parties"] as const;
export const blankVat: VatDefaults = { taxCodeId: null, taxMode: "exclusive", roundVat: false };
const selectClass = "h-10 w-full rounded-md border border-input bg-background px-3 text-sm";

export function VatPartyDefaults({ request, parties, taxCodes }: {
  request: <T>(url: string, options?: RequestInit) => Promise<T>;
  parties: VatParty[];
  taxCodes: TaxCode[];
}) {
  const client = useQueryClient();
  const [selected, setSelected] = useState<number | null>(null);
  const [revision, setRevision] = useState(0);
  const last = useRef<{ body: string; key: string } | null>(null);
  const party = parties.find((party) => party.id === selected);
  const preset = party?.preset ?? blankVat;
  const mutation = useMutation({
    mutationFn: (body: object) => request<VatParty>(party ? `${vatPartyRoute}/${party.id}` : vatPartyRoute, {
      method: party ? "PUT" : "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }),
    onSuccess: async (saved) => {
      last.current = null;
      await client.invalidateQueries({ queryKey: vatPartyKey });
      setSelected(saved.id);
      setRevision((value) => value + 1);
    },
  });
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    const payload = { name: fields.get("name"), type: fields.get("type"), taxCodeId: fields.has("taxCodeId") ? Number(fields.get("taxCodeId")) || null : preset.taxCodeId,
      taxMode: fields.get("taxMode"), roundVat: fields.get("roundVat") === "on" };
    const body = JSON.stringify(payload);
    if (last.current?.body !== body) last.current = { body, key: crypto.randomUUID() };
    mutation.mutate({ ...payload, requestKey: last.current.key });
  }
  return <details className="space-y-3 rounded-xl border p-4">
    <summary className="cursor-pointer font-medium">Customer and supplier VAT defaults</summary>
    <p className="text-sm text-muted-foreground">Defaults fill in when you choose the saved party on a new or editable document. Each document can still be changed before posting.</p>
    <label className="block max-w-md space-y-1 text-sm">Saved party
      <select className={selectClass} value={selected ?? ""} disabled={mutation.isPending} onChange={(event) => {
        setSelected(Number(event.target.value) || null); mutation.reset();
      }}>
        <option value="">Add saved party</option>
        {parties.map((entry) => <option key={entry.id} value={entry.id}>
          {entry.name} · {entry.type === "customer" ? "Customer" : "Supplier"} #{entry.id}
        </option>)}
      </select>
    </label>
    <form key={`${selected}-${revision}`} className="space-y-3" onSubmit={submit}>
      <fieldset className="grid gap-3 sm:grid-cols-2" disabled={mutation.isPending}>
        {!party && <>
          <label className="space-y-1 text-sm">Name<Input name="name" required maxLength={160} /></label>
          <label className="space-y-1 text-sm">Party type
            <select name="type" className={selectClass}>
              <option value="customer">Customer</option><option value="vendor">Supplier</option>
            </select>
          </label>
        </>}
        <label className="space-y-1 text-sm">Default VAT code
          <select name="taxCodeId" className={selectClass} defaultValue={preset.taxCodeId ?? ""}>
            <option value="">No VAT code</option>
            {taxCodes.map((code) => <option key={code.id} value={code.id} disabled={!code.isActive}>{code.name} · {Number(code.rate)}%{!code.isActive && " (inactive)"}</option>)}
          </select>
        </label>
        <label className="space-y-1 text-sm">Amounts entered
          <select name="taxMode" className={selectClass} defaultValue={preset.taxMode}>
            <option value="exclusive">Exclude VAT</option><option value="inclusive">Include VAT</option>
          </select>
        </label>
        <label className="flex items-center gap-2 text-sm"><input name="roundVat" type="checkbox" defaultChecked={preset.roundVat} /> Round VAT by default</label>
      </fieldset>
      {mutation.error && <p role="alert" className="text-sm text-destructive">{mutation.error.message}</p>}
      {mutation.isSuccess && <p role="status" className="text-sm">VAT defaults saved for {mutation.data.name}.</p>}
      <Button type="submit" disabled={mutation.isPending}>Save defaults</Button>
    </form>
  </details>;
}
