import { useState, type FormEvent } from "react";
import { useMutation } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";

type Preview = {
  rows: Array<{ row: number; code: string; name: string; debit: string; credit: string }>;
  issues: Array<{ row: number; message: string }>;
  debits: string;
  credits: string;
  difference: string;
  balanced: boolean;
};

export function OpeningBalancePreview({
  request,
}: {
  request: <T>(path: string, options?: RequestInit) => Promise<T>;
}) {
  const [csv, setCsv] = useState("");
  const [fileError, setFileError] = useState("");
  const preview = useMutation({
    mutationFn: (content: string) =>
      request<Preview>("/api/accounting/opening-balances/preview", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ csv: content }),
      }),
  });

  function updateCsv(content: string) {
    setCsv(content);
    preview.reset();
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setFileError("");
    preview.mutate(csv);
  }

  const result = preview.data;
  return (
    <section className="space-y-5" aria-label="Opening balance preview">
      <form className="space-y-4 rounded-xl border p-4" onSubmit={submit}>
        <div>
          <h2 className="font-semibold">Preview opening balances</h2>
          <p className="text-sm text-muted-foreground">Check a draft chart-of-accounts import before cutover. This preview is read-only.</p>
        </div>
        <div className="space-y-1">
          <Label htmlFor="opening-balance-file">Select CSV file</Label>
          <Input id="opening-balance-file" type="file" accept=".csv,text/csv" disabled={preview.isPending}
            onChange={async (event) => {
              const file = event.currentTarget.files?.[0];
              if (!file) return;
              setFileError("");
              if (file.size > 48_000) {
                setFileError("Choose a CSV of up to 48 KB.");
                return;
              }
              try {
                updateCsv(await file.text());
              } catch {
                setFileError("Could not read the file. Paste its contents below.");
              }
            }} />
        </div>
        <div className="space-y-1">
          <Label htmlFor="opening-balance-csv">CSV contents</Label>
          <p id="opening-balance-format" className="text-sm text-muted-foreground">
            Use <code>account_code,debit,credit</code>, with one row per active account and no thousands separators.
          </p>
          <Textarea id="opening-balance-csv" aria-describedby="opening-balance-format" rows={6}
            className="font-mono" value={csv} disabled={preview.isPending}
            onChange={(event) => updateCsv(event.target.value)} />
        </div>
        {(fileError || preview.error) && <p role="alert" className="text-sm text-destructive">{fileError || preview.error?.message}</p>}
        <Button type="submit" disabled={preview.isPending || !csv.trim()}>
          {preview.isPending ? "Checking…" : "Check balances"}
        </Button>
      </form>

      {result && (
        <div className="space-y-3 rounded-xl border p-4">
          <h3 className="font-semibold">{result.balanced ? "CSV balances" : "Review balance issues"}</h3>
          <p className="text-sm text-muted-foreground">
            Accepted rows total AED {result.debits} debit and AED {result.credits} credit. Difference AED {result.difference}.
          </p>
          {result.balanced && <p className="text-sm">Opening amounts still require cutover approval and supporting schedules for receivables, payables and inventory.</p>}
          {result.issues.length > 0 && (
            <ul className="list-disc space-y-1 pl-5 text-sm text-destructive">
              {result.issues.map(({ row, message }) => <li key={row}>Row {row} · {message}</li>)}
            </ul>
          )}
          {result.rows.length > 0 && <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead className="border-b text-left">
                <tr><th scope="col" className="py-2">Account</th><th scope="col" className="text-right">Debit (AED)</th><th scope="col" className="text-right">Credit (AED)</th></tr>
              </thead>
              <tbody>
                {result.rows.map((row) => (
                  <tr key={row.row} className="border-b">
                    <td className="py-2">{row.code} · {row.name}</td>
                    <td className="text-right tabular-nums">{row.debit}</td>
                    <td className="text-right tabular-nums">{row.credit}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>}
        </div>
      )}
    </section>
  );
}
