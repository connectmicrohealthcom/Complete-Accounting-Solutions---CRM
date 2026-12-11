import { useState, type FormEvent } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { CardPayout } from "./card-payout";
import { Label } from "@/components/ui/label";

type LedgerAccount = { id: number; code: string; name: string; type: string; isActive: boolean };
type Bank = { id: number; name: string; isActive: boolean; currency: string };
type Deposit = { id: number; bankAccountId: number; transactionDate: string; description: string; amount: string; reference: string | null; reconciliationStatus: string; matchedJournalLineId: number | null };
type Candidate = { id: number; journalId: number; entryDate: string; description: string; amount: string };
const base = "/api/accounting";
const key = ["accounting", "bank-reconciliation"] as const;
const selectClass = "h-10 w-full rounded-md border border-input bg-background px-3 text-sm";
const json = (body: object): RequestInit => ({ method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

export function BankReconciliation({ request, accounts, canSettle, canMatch, canSetUp, canRecord, onLedgerChange }: {
  request: <T>(url: string, options?: RequestInit) => Promise<T>;
  accounts: LedgerAccount[];
  canSettle: boolean;
  canMatch: boolean;
  canSetUp: boolean;
  canRecord: boolean;
  onLedgerChange: () => Promise<void>;
}) {
  const client = useQueryClient();
  const [reviewId, setReviewId] = useState<number | null>(null);
  const [selectedLine, setSelectedLine] = useState("");
  const banks = useQuery({ queryKey: [...key, "accounts"], queryFn: () => request<Bank[]>(`${base}/bank-accounts`) });
  const deposits = useQuery({ queryKey: [...key, "deposits"], queryFn: () => request<Deposit[]>(`${base}/bank-transactions`) });
  const matches = useQuery({
    queryKey: [...key, "matches", reviewId], enabled: reviewId !== null,
    queryFn: () => request<Candidate[]>(`${base}/bank-transactions/${reviewId}/matches`),
  });
  const refresh = () => client.invalidateQueries({ queryKey: key });
  const addBank = useMutation({ mutationFn: (fields: object) => request(`${base}/bank-accounts`, json(fields)), onSuccess: refresh });
  const record = useMutation({ mutationFn: (fields: object) => request(`${base}/bank-transactions`, json(fields)), onSuccess: refresh });
  const decide = useMutation({
    mutationFn: ({ id, lineId }: { id: number; lineId?: number }) => request(
      `${base}/bank-transactions/${id}/${lineId ? "reconcile" : "unmatch"}`,
      json(lineId ? { journalLineId: lineId } : {}),
    ),
    onSuccess: async () => { setReviewId(null); setSelectedLine(""); await refresh(); },
  });

  async function submit(event: FormEvent<HTMLFormElement>, action: typeof addBank | typeof record) {
    event.preventDefault();
    const form = event.currentTarget;
    try {
      await action.mutateAsync(Object.fromEntries(new FormData(form)));
      form.reset();
    } catch {
      // The error is displayed next to the form.
    }
  }
  const active = banks.data?.filter((bank) => bank.isActive && bank.currency === "AED") ?? [];
  const mapped = accounts.filter((account) => account.isActive && account.type === "asset" && !["1000", "1010", "1100", "1200", "2110"].includes(account.code));

  return <section className="space-y-5" aria-label="Bank reconciliation">
    {canSetUp && <details className="rounded-xl border p-4">
      <summary className="cursor-pointer font-semibold">Set up a bank account</summary>
      <form onSubmit={(event) => submit(event, addBank)} className="mt-4 space-y-3">
        <div className="grid gap-3 sm:grid-cols-2">
          <div className="space-y-1"><Label htmlFor="bank-name">Bank nickname</Label><Input id="bank-name" name="name" required maxLength={100} /></div>
          <div className="space-y-1"><Label htmlFor="bank-ledger">Ledger account</Label>
            <select id="bank-ledger" name="accountId" className={selectClass} required defaultValue="">
              <option value="">Choose a bank ledger account</option>
              {mapped.map((account) => <option key={account.id} value={account.id}>{account.code} · {account.name}</option>)}
            </select>
          </div>
        </div>
        {addBank.error && <p role="alert" className="text-destructive">{addBank.error.message}</p>}
        <Button type="submit" disabled={addBank.isPending}>Save bank account</Button>
      </form>
    </details>}

    {canRecord && <form onSubmit={(event) => submit(event, record)} className="space-y-3 rounded-xl border p-4">
      <h2 className="font-semibold">Record a bank transaction</h2>
      <fieldset disabled={record.isPending} className="grid gap-3 sm:grid-cols-2">
        <div className="space-y-1"><Label htmlFor="deposit-bank">Bank account</Label>
          <select id="deposit-bank" name="bankAccountId" className={selectClass} required defaultValue="">
            <option value="">Choose a bank account</option>
            {active.map((bank) => <option key={bank.id} value={bank.id}>{bank.name}</option>)}
          </select>
        </div>
        <div className="space-y-1"><Label htmlFor="bank-direction">Direction</Label>
          <select id="bank-direction" name="direction" className={selectClass} defaultValue="deposit">
            <option value="deposit">Deposit</option>
            <option value="withdrawal">Withdrawal</option>
          </select>
        </div>
        <div className="space-y-1"><Label htmlFor="deposit-date">Transaction date</Label><Input id="deposit-date" name="transactionDate" type="date" required /></div>
        <div className="space-y-1"><Label htmlFor="deposit-amount">Amount (AED)</Label><Input id="deposit-amount" name="amount" inputMode="decimal" pattern="[0-9]+([.][0-9]{1,2})?" required /></div>
        <div className="space-y-1"><Label htmlFor="deposit-reference">Bank reference (optional)</Label><Input id="deposit-reference" name="reference" maxLength={200} /></div>
        <div className="space-y-1 sm:col-span-2"><Label htmlFor="deposit-description">Description</Label><Input id="deposit-description" name="description" maxLength={200} required /></div>
      </fieldset>
      {(record.error || banks.error) && <p role="alert" className="text-destructive">{(record.error ?? banks.error)?.message}</p>}
      <Button type="submit" disabled={record.isPending || !active.length}>Record transaction</Button>
    </form>}

    <div className="space-y-3">
      <h2 className="font-semibold">Bank transactions</h2>
      {deposits.isPending && <p role="status">Loading transactions…</p>}
      {deposits.error && <p role="alert">{deposits.error.message}</p>}
      {deposits.data?.length === 0 && <p className="text-sm text-muted-foreground">No bank transactions recorded yet.</p>}
      {deposits.data?.map((deposit) => <div key={deposit.id} className="space-y-3 rounded-xl border p-4">
        <div className="flex flex-wrap justify-between gap-3">
          <div>
            <p className="font-medium">{deposit.description} · {deposit.amount.startsWith("-") ? "Withdrawal" : "Deposit"} · AED {deposit.amount.replace(/^-/, "")}</p>
            <p className="text-sm text-muted-foreground">{deposit.transactionDate} · {banks.data?.find((bank) => bank.id === deposit.bankAccountId)?.name ?? "Bank account"}{deposit.reference && ` · ${deposit.reference}`}</p>
          </div>
          {canMatch && (deposit.reconciliationStatus === "reconciled" ? (
            <Button variant="outline" disabled={decide.isPending} onClick={() => { setReviewId(deposit.id); decide.mutate({ id: deposit.id }); }}>Remove confirmed match</Button>
          ) : (
            <Button variant="outline" disabled={decide.isPending} onClick={() => { decide.reset(); setSelectedLine(""); setReviewId(reviewId === deposit.id ? null : deposit.id); }}>Review matches</Button>
          ))}
        </div>
        <p className="text-sm">{deposit.reconciliationStatus === "reconciled" ? `Matched · Journal line #${deposit.matchedJournalLineId}` : "Unmatched"}</p>
        {canSettle && !deposit.amount.startsWith("-") && <CardPayout deposit={deposit} accounts={accounts}
          request={request} onLedgerChange={onLedgerChange} />}
        {reviewId === deposit.id && decide.error && <p role="alert" className="text-destructive">{decide.error.message}</p>}
        {reviewId === deposit.id && deposit.reconciliationStatus === "unreconciled" && (
          <div className="space-y-2">
            {matches.isPending && <p role="status">Checking the ledger…</p>}
            {matches.error && <p role="alert">{matches.error.message}</p>}
            {matches.data?.length === 0 && <p className="text-sm text-muted-foreground">No exact match. Review the bank transaction and its ledger posting.</p>}
            {!!matches.data?.length && <>
              <Label htmlFor="deposit-match">Matching journal entry</Label>
              <select id="deposit-match" className={selectClass} value={selectedLine} onChange={(event) => setSelectedLine(event.target.value)}>
                <option value="">Choose the exact match you verified</option>
                {matches.data.map((item) => <option key={item.id} value={item.id}>#{item.journalId} · {item.description} · {item.entryDate} · AED {item.amount}</option>)}
              </select>
              <Button disabled={!selectedLine || decide.isPending} onClick={() => decide.mutate({ id: deposit.id, lineId: Number(selectedLine) })}>Confirm bank match</Button>
            </>}
          </div>
        )}
      </div>)}
    </div>
  </section>;
}
