import { useRef, useState, type FormEvent } from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";

type AccountOption = { id: number; code: string; name: string; isActive: boolean };
type Line = { id: number; accountId: string; side: "debit" | "credit"; amount: string };
type JournalInput = {
  entryDate: string;
  description: string;
  lines: Array<{ accountId: number; debit?: string; credit?: string }>;
};

const emptyLines: Line[] = [
  { id: 0, accountId: "", side: "debit", amount: "" },
  { id: 1, accountId: "", side: "credit", amount: "" },
];

const businessDate = () => new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Dubai" }).format(new Date());
const selectClass = "flex h-9 w-full rounded-md border border-input bg-background px-3 text-sm";

export function ManualJournalDialog({
  accounts,
  onPost,
}: {
  accounts: AccountOption[];
  onPost: (journal: JournalInput) => Promise<void>;
}) {
  const activeAccounts = accounts.filter((account) => account.isActive);
  const [open, setOpen] = useState(false);
  const [entryDate, setEntryDate] = useState(businessDate);
  const [description, setDescription] = useState("");
  const [lines, setLines] = useState(emptyLines);
  const [posting, setPosting] = useState(false);
  const [error, setError] = useState("");
  const nextLineId = useRef(2);

  function changeOpen(next: boolean) {
    if (posting) return;
    if (next) {
      setEntryDate(businessDate());
      setDescription("");
      setLines(emptyLines);
      setError("");
    }
    setOpen(next);
  }

  function changeLine(id: number, values: Partial<Omit<Line, "id">>) {
    setLines((current) => current.map((line) => line.id === id ? { ...line, ...values } : line));
  }

  async function post(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (posting) return;
    setError("");
    setPosting(true);
    try {
      await onPost({
        entryDate,
        description: description.trim(),
        lines: lines.map(({ accountId, side, amount }) => ({ accountId: Number(accountId), [side]: amount })),
      });
      setOpen(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Unable to post this journal.");
    } finally {
      setPosting(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={changeOpen}>
      <DialogTrigger asChild>
        <Button disabled={activeAccounts.length < 2}>New journal</Button>
      </DialogTrigger>
      <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-3xl" aria-describedby={undefined}>
        <DialogHeader>
          <DialogTitle>Post a manual journal</DialogTitle>
        </DialogHeader>
        <form onSubmit={post} className="space-y-4">
          <fieldset disabled={posting} className="space-y-4">
            <div className="grid gap-3 sm:grid-cols-[11rem_1fr]">
              <div className="space-y-1">
                <Label htmlFor="journal-entry-date">Entry date</Label>
                <Input id="journal-entry-date" type="date" value={entryDate} onChange={(event) => setEntryDate(event.target.value)} required />
              </div>
              <div className="space-y-1">
                <Label htmlFor="journal-description">Description</Label>
                <Input id="journal-description" value={description} onChange={(event) => setDescription(event.target.value)} required />
              </div>
            </div>

            {lines.map((line, index) => (
              <fieldset key={line.id} className="grid items-end gap-2 rounded-md border px-3 pb-3 sm:grid-cols-[minmax(0,1fr)_7rem_9rem_auto]">
                <legend className="px-1 text-sm text-muted-foreground">Line {index + 1}</legend>
                <div className="space-y-1">
                  <Label htmlFor={`journal-account-${line.id}`}>Account</Label>
                  <select id={`journal-account-${line.id}`} className={selectClass} value={line.accountId} onChange={(event) => changeLine(line.id, { accountId: event.target.value })} required>
                    <option value="">Select an account</option>
                    {activeAccounts.map((account) => <option key={account.id} value={account.id}>{account.code} · {account.name}</option>)}
                  </select>
                </div>
                <div className="space-y-1">
                  <Label htmlFor={`journal-side-${line.id}`}>Side</Label>
                  <select id={`journal-side-${line.id}`} className={selectClass} value={line.side} onChange={(event) => changeLine(line.id, { side: event.target.value === "debit" ? "debit" : "credit" })}>
                    <option value="debit">Debit</option>
                    <option value="credit">Credit</option>
                  </select>
                </div>
                <div className="space-y-1">
                  <Label htmlFor={`journal-amount-${line.id}`}>Amount (AED)</Label>
                  <Input id={`journal-amount-${line.id}`} type="number" min="0.01" step="0.01" value={line.amount} onChange={(event) => changeLine(line.id, { amount: event.target.value })} required />
                </div>
                <Button type="button" variant="ghost" disabled={lines.length === 2} aria-label={`Remove line ${index + 1}`} onClick={() => setLines((current) => current.filter((item) => item.id !== line.id))}>
                  Remove
                </Button>
              </fieldset>
            ))}
            <Button type="button" variant="outline" onClick={() => {
              const id = nextLineId.current++;
              setLines((current) => [...current, { id, accountId: "", side: "debit", amount: "" }]);
            }}>
              Add line
            </Button>
          </fieldset>
          {error && <p className="text-sm text-destructive" role="alert">{error}</p>}
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => changeOpen(false)} disabled={posting}>Cancel</Button>
            <Button type="submit" disabled={posting || !description.trim()}>{posting ? "Posting…" : "Post journal"}</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
