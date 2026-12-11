import { useRef, useState, type FormEvent } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Checkbox } from "@/components/ui/checkbox";
import { SplitPaymentForm } from "./split-payment-form";
import { PaymentRefunds } from "./payment-refunds";
import {
  AlertDialog, AlertDialogCancel, AlertDialogContent, AlertDialogDescription,
  AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from "@/components/ui/alert-dialog";

type Requester = <T>(url: string, options?: RequestInit) => Promise<T>;
type Workspace = {
  balances: Array<{ id: number; journalId: number; date: string; description: string; accountCode: "1100" | "2000"; original: string; remaining: string; pending: string; available: string }>;
  accounts: Array<{ id: number; code: string; name: string }>;
  history: Array<{
    payment: { id: number; batchId: number | null; amount: string; paymentDate: string; status: "pending" | "approved" | "cancelled" | "reversed"; postingId: number | null; reference: string | null };
    source: string;
    sourceJournalId: number;
    canCancel: boolean;
  }>;
  canApprove: boolean;
  canManageApprovers: boolean;
};
type Approver = { id: number; name: string; allowed: boolean };

const paymentsKey = ["accounting", "payments"] as const;
const approversKey = ["accounting", "payment-approvers"] as const;
const selectClass = "h-10 w-full rounded-md border border-input bg-background px-3 text-sm";
const base = "/api/accounting/payments";
function json(method: "POST" | "PUT", body: object): RequestInit {
  return { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) };
}

export function AccountingPayments({ request, onLedgerChange }: { request: Requester; onLedgerChange: () => void }) {
  const queryClient = useQueryClient();
  const [selected, setSelected] = useState("");
  const [amount, setAmount] = useState("");
  const [fundsAccount, setFundsAccount] = useState("");
  const [decision, setDecision] = useState<{ id: number; amount: string; action: "approve" | "cancel" | "reverse"; batch?: boolean } | null>(null);
  const requestKey = useRef<string | null>(null);
  const data = useQuery({ queryKey: paymentsKey, queryFn: () => request<Workspace>(base) });
  const workspace = data.data;
  const balance = workspace?.balances.find((item) => String(item.id) === selected);
  const accounts = workspace?.accounts.filter((account) => balance?.accountCode !== "2000" || account.code !== "1010");
  const funds = accounts?.find((account) => String(account.id) === fundsAccount);
  const approvers = useQuery({
    queryKey: approversKey, queryFn: () => request<Approver[]>(`${base}/approvers`), enabled: !!workspace?.canManageApprovers,
  });
  const refresh = () => queryClient.invalidateQueries({ queryKey: paymentsKey });
  const record = useMutation({
    mutationFn: (payload: object) => request(base, json("POST", payload)),
    onSuccess: refresh,
  });
  const change = useMutation({
    mutationFn: ({ id, action, batch }: NonNullable<typeof decision>) => request(
      action === "reverse" ? `/api/accounting/journals/${id}/reverse` : `${batch ? "/api/accounting/payment-batches" : base}/${id}/${action}`,
      { method: "POST" },
    ),
    onSuccess: async (_, variables) => {
      await refresh();
      if (variables.action !== "cancel") onLedgerChange();
      setDecision(null);
    },
  });
  const grant = useMutation({
    mutationFn: ({ id, allowed }: { id: number; allowed: boolean }) => request(`${base}/approvers/${id}`, json("PUT", { allowed })),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: approversKey }),
  });

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const fields = new FormData(form);
    requestKey.current ??= crypto.randomUUID();
    try {
      await record.mutateAsync({
        requestKey: requestKey.current, sourceLineId: Number(selected), fundsAccountId: Number(fundsAccount),
        amount, paymentDate: fields.get("paymentDate"), reference: fields.get("reference"),
      });
      requestKey.current = null;
      setAmount("");
      form.reset();
    } catch {
      // Show the request error and keep the entered details for retry.
    }
  }

  if (data.isPending) return <p role="status">Loading payments…</p>;
  if (!workspace) return <p role="alert">{data.error?.message ?? "Could not load payments."}</p>;

  const history = workspace.history.filter((item) => item.payment.batchId == null);
  const splitGroups = new Map<number, Workspace["history"]>();
  for (const item of workspace.history) {
    if (item.payment.batchId == null) continue;
    const group = splitGroups.get(item.payment.batchId) ?? [];
    group.push(item);
    splitGroups.set(item.payment.batchId, group);
  }

  return (
    <section className="space-y-5" aria-label="Accounting payments">
      <form className="space-y-4 rounded-xl border p-4" onSubmit={submit}>
        <h2 className="font-semibold">Record a payment</h2>
        {workspace.balances.length === 0 &&
          <p className="text-sm text-muted-foreground">Post a receivable or payable balance to record a payment against it.</p>}
        <fieldset disabled={record.isPending} className="grid gap-3 sm:grid-cols-2">
          <div className="space-y-1">
            <Label htmlFor="payment-balance">Outstanding balance</Label>
            <select id="payment-balance" className={selectClass} required value={selected} onChange={(event) => {
              setSelected(event.target.value);
              setAmount("");
              setFundsAccount("");
            }}>
              <option value="">Choose a posted balance</option>
              {workspace.balances.map((item) => <option key={item.id} value={item.id}>
                {item.accountCode === "1100" ? "Customer" : "Supplier"} · #{item.journalId} · {item.description} · AED {item.remaining}
              </option>)}
            </select>
          </div>
          <div className="space-y-1">
            <Label htmlFor="payment-account">Payment account</Label>
            <select id="payment-account" className={selectClass} required value={fundsAccount} onChange={(event) => setFundsAccount(event.target.value)}>
              <option value="">Choose cash, bank or card clearing</option>
              {accounts?.map((account) => <option key={account.id} value={account.id}>{account.code} · {account.name}</option>)}
            </select>
          </div>
          <div className="space-y-1">
            <Label htmlFor="payment-amount">Amount (AED)</Label>
            <div className="flex gap-2">
              <Input id="payment-amount" inputMode="decimal" pattern="[0-9]+([.][0-9]{1,2})?" required value={amount} onChange={(event) => setAmount(event.target.value)} />
              <Button type="button" variant="outline" disabled={!balance || Number(balance.available) <= 0} onClick={() => setAmount(balance?.available ?? "")}>Use available balance</Button>
            </div>
          </div>
          <div className="space-y-1">
            <Label htmlFor="payment-date">Payment date</Label>
            <Input id="payment-date" name="paymentDate" type="date" min={balance?.date} required />
          </div>
          <div className="space-y-1 sm:col-span-2">
            <Label htmlFor="payment-reference">Receipt or transfer reference (optional)</Label>
            <Input id="payment-reference" name="reference" maxLength={200} />
          </div>
        </fieldset>
        {balance && <p className="text-sm">Still owed AED {balance.remaining} · Pending approval AED {balance.pending} · Available AED {balance.available}</p>}
        {funds?.code === "1010" && <p className="text-sm text-muted-foreground">Card clearing records the customer payment. The bank deposit is checked separately.</p>}
        {record.error && <p role="alert" className="text-sm text-destructive">{record.error.message}</p>}
        <Button type="submit" disabled={record.isPending || !balance || Number(balance.available) <= 0}>
          {record.isPending ? "Recording…" : "Record for approval"}
        </Button>
      </form>

      <SplitPaymentForm balances={workspace.balances} accounts={workspace.accounts} request={request} />

      <div className="space-y-3">
        <h2 className="font-semibold">Payment history</h2>
        {workspace.history.length === 0 && <p className="text-sm text-muted-foreground">No payments recorded yet.</p>}
        {history.map(({ payment, source, sourceJournalId, canCancel }) =>
          <div key={payment.id} className="flex flex-wrap justify-between gap-3 rounded-xl border p-4">
            <div>
              <p className="font-medium">AED {payment.amount} · {payment.status === "pending" ? "Pending approval" : payment.status}</p>
              <p className="text-sm text-muted-foreground">{payment.paymentDate} · Journal #{sourceJournalId} · {source}</p>
              {(payment.reference || payment.postingId) && <p className="text-sm text-muted-foreground">{payment.reference}{payment.postingId && ` · Payment journal #${payment.postingId}`}</p>}
            </div>
            {payment.status === "pending" && <div className="flex flex-wrap gap-2">
              {canCancel && <Button variant="outline" onClick={() => { change.reset(); setDecision({ id: payment.id, amount: payment.amount, action: "cancel" }); }}>Cancel payment</Button>}
              {workspace.canApprove && <Button onClick={() => { change.reset(); setDecision({ id: payment.id, amount: payment.amount, action: "approve" }); }}>Approve payment</Button>}
            </div>}
            {payment.status === "approved" && workspace.canApprove && payment.postingId != null && (
              <Button variant="outline" onClick={() => {
                change.reset();
                setDecision({ id: payment.postingId!, amount: payment.amount, action: "reverse" });
              }}>Reverse payment</Button>
            )}
            {payment.postingId != null && <PaymentRefunds payment={payment} accounts={workspace.accounts} canApprove={workspace.canApprove} request={request} onLedgerChange={onLedgerChange} />}
          </div>,
        )}
        {[...splitGroups].map(([id, allocations]) => {
          const { payment, canCancel } = allocations[0];
          const total = allocations.reduce((sum, row) => sum + Number(row.payment.amount), 0).toFixed(2);
          return <div key={id} className="space-y-3 rounded-xl border p-4">
            <p className="font-medium">Split payment #{id} · AED {total} · {payment.status === "pending" ? "Pending approval" : payment.status}</p>
            <p className="text-sm text-muted-foreground">{payment.paymentDate}{payment.reference && ` · ${payment.reference}`}{payment.postingId && ` · Payment journal #${payment.postingId}`}</p>
            {allocations.map((row) => <div key={row.payment.id} className="space-y-2 border-t pt-2">
              <p className="text-sm">AED {row.payment.amount} · Journal #{row.sourceJournalId} · {row.source}</p>
              {row.payment.postingId != null && <PaymentRefunds payment={row.payment} accounts={workspace.accounts}
                canApprove={workspace.canApprove} request={request} onLedgerChange={onLedgerChange} />}
            </div>)}
            <div className="flex flex-wrap gap-2">
              {payment.status === "pending" && canCancel && <Button variant="outline" onClick={() => {
                change.reset(); setDecision({ id, amount: total, action: "cancel", batch: true });
              }}>Cancel split payment</Button>}
              {payment.status === "pending" && workspace.canApprove && <Button onClick={() => {
                change.reset(); setDecision({ id, amount: total, action: "approve", batch: true });
              }}>Approve split payment</Button>}
              {payment.status === "approved" && workspace.canApprove && payment.postingId != null && <Button variant="outline" onClick={() => {
                change.reset(); setDecision({ id: payment.postingId!, amount: total, action: "reverse", batch: true });
              }}>Reverse split payment</Button>}
            </div>
          </div>;
        })}
      </div>

      {workspace.canManageApprovers && <div className="space-y-3 rounded-xl border p-4">
        <h2 className="font-semibold">Payment approvers</h2>
        <p className="text-sm text-muted-foreground">Administrators can approve payments. Grant approval access to individual managers here.</p>
        {approvers.data?.length === 0 && <p className="text-sm text-muted-foreground">No active managers.</p>}
        {(approvers.error || grant.error) && <p role="alert" className="text-sm text-destructive">{(grant.error ?? approvers.error)?.message}</p>}
        {approvers.data?.map((item) => <div key={item.id} className="flex items-center gap-2">
          <Checkbox id={`approver-${item.id}`} checked={item.allowed} disabled={grant.isPending}
            onCheckedChange={(checked) => grant.mutate({ id: item.id, allowed: checked === true })} />
          <Label htmlFor={`approver-${item.id}`}>{item.name}</Label>
        </div>)}
      </div>}

      <AlertDialog open={!!decision} onOpenChange={(open) => { if (!open && !change.isPending) setDecision(null); }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{decision?.action === "approve" ? "Confirm payment" : decision?.action === "reverse" ? "Reverse this payment?" : "Cancel this payment?"}</AlertDialogTitle>
            <AlertDialogDescription>{decision?.action === "approve"
              ? `Confirm you have verified the AED ${decision.amount} payment. CAS will post it to the ledger.`
              : decision?.action === "reverse" ? `CAS will post a reversal and restore AED ${decision.amount} to the outstanding balance.`
              : "This will release the amount reserved by this pending payment."}</AlertDialogDescription>
          </AlertDialogHeader>
          {change.error && <p role="alert" className="text-sm text-destructive">{change.error.message}</p>}
          <AlertDialogFooter>
            <AlertDialogCancel disabled={change.isPending}>Go back</AlertDialogCancel>
            <Button disabled={change.isPending || !decision} onClick={() => { if (decision) change.mutate(decision); }}>
              {change.isPending ? "Saving…" : decision?.action === "approve" ? "Confirm approval" : decision?.action === "reverse" ? "Confirm reversal" : "Confirm cancellation"}
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </section>
  );
}
