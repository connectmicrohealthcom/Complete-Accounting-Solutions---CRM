import { useState, type FormEvent } from "react";
import { useQuery } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";

type AccountTotal = { code: string; name: string; amount: number };
type ProfitAndLoss = { revenue: AccountTotal[]; expenses: AccountTotal[]; netProfit: number };
type CashProfitAndLoss = ProfitAndLoss & { excludedPostings: number; clearingReceipts: number; excludedRefunds: number };
type BalanceAccount = { code: string; name: string; type: "asset" | "liability" | "equity"; balance: number };

const today = () => new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Dubai" }).format(new Date());
const money = new Intl.NumberFormat("en-AE", { style: "currency", currency: "AED" });

function AmountTable({ title, rows, total }: { title: string; rows: AccountTotal[]; total?: number }) {
  return <div className="space-y-2">
    <h3 className="font-medium">{title}</h3>
    {rows.length === 0 ? <p className="text-sm text-muted-foreground">No posted amounts.</p> : (
      <table className="w-full text-sm">
        <thead><tr className="border-b text-left"><th scope="col" className="py-1">Account</th><th scope="col" className="text-right">Amount</th></tr></thead>
        <tbody>{rows.map((row) => <tr key={row.code} className="border-b">
          <td className="py-1">{row.code ? `${row.code} · ` : ""}{row.name}</td>
          <td className="text-right tabular-nums">{money.format(row.amount)}</td>
        </tr>)}</tbody>
      </table>
    )}
    {total !== undefined && <p className="text-sm font-medium">Total {money.format(total)}</p>}
  </div>;
}

export function FinancialStatements({
  request,
}: {
  request: <T>(path: string, options?: RequestInit) => Promise<T>;
}) {
  const [range, setRange] = useState({ from: "", to: "", basis: "accrual" });
  const [rangeError, setRangeError] = useState("");
  const reports = useQuery({
    queryKey: ["accounting", "statements", range],
    queryFn: async () => {
      const asOf = range.to || today();
      const dated = new URLSearchParams({ to: asOf });
      if (range.from) dated.set("from", range.from);
      if (range.basis === "cash") {
        const period = await request<CashProfitAndLoss>(`/api/accounting/cash-profit-loss?${dated}`);
        return { basis: "cash" as const, period, asOf };
      }
      const [period, position, cumulative] = await Promise.all([
        request<ProfitAndLoss>(`/api/accounting/profit-loss?${dated}`),
        request<BalanceAccount[]>(`/api/accounting/balance-sheet?to=${asOf}`),
        range.from ? request<ProfitAndLoss>(`/api/accounting/profit-loss?to=${asOf}`) : undefined,
      ]);
      return { basis: "accrual" as const, period, position, profitToDate: cumulative?.netProfit ?? period.netProfit, asOf };
    },
  });
  function applyRange(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const from = String(form.get("from") ?? "");
    const to = String(form.get("to") ?? "") || today();
    if (from && from > to) {
      setRangeError("The start date must be on or before the end date.");
      return;
    }
    setRangeError("");
    setRange({ from, to, basis: String(form.get("basis") ?? "accrual") });
  }
  const data = reports.data;

  return <section className="space-y-4" aria-label="Financial statements">
    <form className="space-y-3 rounded-xl border p-4" onSubmit={applyRange}>
      <h2 className="font-semibold">Financial statements</h2>
      <div className="grid items-end gap-3 sm:grid-cols-[1fr_1fr_1fr_auto]">
        <div className="space-y-1"><Label htmlFor="report-from">From</Label><Input id="report-from" name="from" type="date" /></div>
        <div className="space-y-1"><Label htmlFor="report-to">Through</Label><Input id="report-to" name="to" type="date" defaultValue={today()} /></div>
        <div className="space-y-1">
          <Label htmlFor="report-basis">Accounting basis</Label>
          <select id="report-basis" name="basis" defaultValue={range.basis} className="h-10 w-full rounded-md border border-input bg-background px-3 text-sm">
            <option value="accrual">Accrual</option>
            <option value="cash">Cash</option>
          </select>
        </div>
        <Button type="submit">Apply dates</Button>
      </div>
      {rangeError && <p role="alert" className="text-sm text-destructive">{rangeError}</p>}
    </form>
    {reports.isPending && <p role="status">Loading statements…</p>}
    {reports.error && <p role="alert" className="text-sm text-destructive">{reports.error.message}</p>}
    {data && <>
      <section className="space-y-4 rounded-xl border p-4">
        <div>
          <h2 className="font-semibold">Profit and loss · {data.basis === "cash" ? "Cash basis" : "Accrual basis"}</h2>
          <p className="text-sm text-muted-foreground">{range.from ? `${range.from} through ${data.asOf}` : `All activity through ${data.asOf}`}</p>
        </div>
        {data.basis === "cash" && <p className="text-sm text-muted-foreground">
          Includes cash and bank sales, expenses, approved invoice and bill payments, and confirmed card payouts.
          Other profit-and-loss postings excluded in this date range: {data.period.excludedPostings}. Card receipts awaiting settlement: {data.period.clearingReceipts}. Refunds outside the report coverage: {data.period.excludedRefunds}.
        </p>}
        <div className="grid gap-4 lg:grid-cols-2"><AmountTable title="Revenue" rows={data.period.revenue} /><AmountTable title="Expenses" rows={data.period.expenses} /></div>
        <p className="text-sm font-medium">Net profit {money.format(data.period.netProfit)}</p>
      </section>
      {data.basis === "accrual" && <section className="space-y-4 rounded-xl border p-4">
        <div>
          <h2 className="font-semibold">Balance sheet</h2>
          <p className="text-sm text-muted-foreground">As of {data.asOf}</p>
        </div>
        <div className="grid gap-4 lg:grid-cols-3">
          {(["asset", "liability", "equity"] as const).map((type) => {
            const rows = data.position.filter((row) => row.type === type).map((row) => ({
              code: row.code, name: row.name, amount: type === "asset" ? row.balance : -row.balance,
            }));
            if (type === "equity") rows.push({ code: "", name: "Unclosed profit and loss", amount: data.profitToDate });
            const total = rows.reduce((sum, row) => sum + row.amount, 0);
            return <AmountTable key={type} title={{ asset: "Assets", liability: "Liabilities", equity: "Equity" }[type]} rows={rows} total={total} />;
          })}
        </div>
      </section>}
    </>}
  </section>;
}
