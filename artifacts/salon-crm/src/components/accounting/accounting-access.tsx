import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

const settings = [
  ["post_documents", "Post invoices and bills"],
  ["post_credits", "Post credits"],
  ["reverse_documents", "Reverse documents and credits"],
  ["opening_balances", "Post opening balances"],
  ["reopen_periods", "Reopen periods"],
  ["manage_vat", "Configure VAT codes"],
  ["view_audit", "View and export audit history"],
  ["extend_prepaid", "Extend gift card and membership expiry"],
  ["settle_card_payouts", "Confirm card payouts"],
  ["manage_staff_payables", "Record and settle staff payables"],
  ["manage_prepaid_balances", "Post prepaid balances and changes"],
  ["manage_internal_stock", "Record and view internal stock movements"],
  ["write_off_receivables", "Write off customer balances"],
  ["close_periods", "Close accounting periods"],
  ["manage_bank_matches", "Confirm or remove bank matches"],
  ["manage_bank_accounts", "Set up bank accounts"],
  ["record_bank_transactions", "Record bank transactions"],
  ["post_manual_journals", "Post manual journals"],
  ["reverse_manual_journals", "Reverse manual journals"],
] as const;
type Capability = (typeof settings)[number][0];

export type AccountingAccess = { capabilities: Capability[]; canManage: boolean };
type Manager = { id: number; name: string; capabilities: Capability[] };
const key = ["accounting", "access-staff"] as const;
const route = "/api/accounting/access/staff";

export function AccountingAccessSettings({ request }: {
  request: <T>(path: string, options?: RequestInit) => Promise<T>;
}) {
  const client = useQueryClient();
  const managers = useQuery({ queryKey: key, queryFn: () => request<Manager[]>(route) });
  const change = useMutation({
    mutationFn: ({ id, capability, allowed }: { id: number; capability: Capability; allowed: boolean }) => request(
      `${route}/${id}`, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ capability, allowed }) },
    ),
    onSuccess: () => client.invalidateQueries({ queryKey: key }),
  });

  return <section className="space-y-4" aria-label="Accounting access">
    <h2 className="font-semibold">Finance manager permissions</h2>
    {managers.isPending && <p role="status" className="text-sm">Loading finance managers…</p>}
    {managers.error && <p role="alert" className="text-sm text-destructive">{managers.error.message}</p>}
    {change.error && <p role="alert" className="text-sm text-destructive">{change.error.message}</p>}
    {managers.data?.length === 0 && <p className="text-sm text-muted-foreground">There are no active finance managers.</p>}
    {managers.data?.map((manager) => <fieldset key={manager.id} disabled={change.isPending} className="grid gap-2 rounded-xl border p-4 sm:grid-cols-2">
      <legend className="px-1 font-medium">{manager.name}</legend>
      {settings.map(([capability, label]) => <label className="flex items-center gap-2 text-sm" key={capability}>
        <input type="checkbox" checked={manager.capabilities.includes(capability)}
          onChange={(event) => change.mutate({ id: manager.id, capability, allowed: event.target.checked })} />
        {label}
      </label>)}
    </fieldset>)}
  </section>;
}
