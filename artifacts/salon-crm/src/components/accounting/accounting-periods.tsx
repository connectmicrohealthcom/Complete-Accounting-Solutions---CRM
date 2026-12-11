import { useState, type FormEvent } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  AlertDialog, AlertDialogCancel, AlertDialogContent, AlertDialogDescription,
  AlertDialogFooter, AlertDialogHeader, AlertDialogTitle, AlertDialogTrigger,
} from "@/components/ui/alert-dialog";

type Period = {
  id: number;
  name: string;
  startDate: string;
  endDate: string;
  status: "open" | "closed";
  closedAt: string | null;
};

const periodsKey = ["accounting", "periods"] as const;

export function AccountingPeriods({
  request, canReopen, canClose,
}: {
  request: <T>(path: string, options?: RequestInit) => Promise<T>;
  canReopen: boolean;
  canClose: boolean;
}) {
  const queryClient = useQueryClient();
  const [closing, setClosing] = useState<Period | null>(null);
  const [reopening, setReopening] = useState<Period | null>(null);
  const periods = useQuery({
    queryKey: periodsKey,
    queryFn: () => request<Period[]>("/api/accounting/periods"),
  });

  const refresh = () => queryClient.invalidateQueries({ queryKey: periodsKey });
  const create = useMutation({
    mutationFn: (fields: { name: string; startDate: string; endDate: string }) =>
      request<Period>("/api/accounting/periods", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(fields),
      }),
    onSuccess: refresh,
  });
  const close = useMutation({
    mutationFn: (period: Period) =>
      request<Period>(`/api/accounting/periods/${period.id}/close`, { method: "POST" }),
    onSuccess: async () => {
      await refresh();
      setClosing(null);
    },
  });

  const reopen = useMutation({
    mutationFn: ({ period, reason }: { period: Period; reason: string }) =>
      request<Period>(`/api/accounting/periods/${period.id}/reopen`, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ reason }),
      }),
    onSuccess: async () => {
      await refresh();
      setReopening(null);
    },
  });

  async function createPeriod(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const fields = new FormData(form);
    try {
      await create.mutateAsync({
        name: String(fields.get("name") ?? "").trim(),
        startDate: String(fields.get("startDate") ?? ""),
        endDate: String(fields.get("endDate") ?? ""),
      });
      form.reset();
    } catch {
      // The mutation error stays visible next to the form.
    }
  }

  return (
    <section className="space-y-5" aria-label="Accounting periods">
      <form className="space-y-3 rounded-xl border p-4" onSubmit={createPeriod}>
        <h2 className="font-semibold">Create period</h2>
        <div className="grid gap-3 sm:grid-cols-3">
          <div className="space-y-1">
            <Label htmlFor="period-name">Period name</Label>
            <Input id="period-name" name="name" required />
          </div>
          <div className="space-y-1">
            <Label htmlFor="period-start">Start date</Label>
            <Input id="period-start" name="startDate" type="date" required />
          </div>
          <div className="space-y-1">
            <Label htmlFor="period-end">End date</Label>
            <Input id="period-end" name="endDate" type="date" required />
          </div>
        </div>
        {create.error && <p role="alert" className="text-sm text-destructive">{create.error.message}</p>}
        <Button type="submit" disabled={create.isPending}>
          {create.isPending ? "Creating…" : "Create period"}
        </Button>
      </form>
      {periods.isPending && <p role="status" className="text-sm text-muted-foreground">Loading periods…</p>}
      {periods.error && <p role="alert" className="text-sm text-destructive">{periods.error.message}</p>}
      {periods.data?.length === 0 && <p className="text-sm text-muted-foreground">No accounting periods yet.</p>}
      {periods.data?.map((period) => (
        <div key={period.id} className="flex flex-wrap items-center justify-between gap-3 rounded-xl border p-4">
          <div>
            <h3 className="font-medium">{period.name}</h3>
            <p className="text-sm text-muted-foreground">{period.startDate} to {period.endDate}</p>
          </div>
          {period.status === "closed" ? (
            <div className="flex items-center gap-3">
              <span className="text-sm font-medium">Closed</span>
              {canReopen && <AlertDialog open={reopening?.id === period.id} onOpenChange={(open) => {
                if (reopen.isPending) return;
                reopen.reset();
                setReopening(open ? period : null);
              }}>
                <AlertDialogTrigger asChild><Button variant="outline">Reopen period</Button></AlertDialogTrigger>
                <AlertDialogContent>
                  <AlertDialogHeader>
                    <AlertDialogTitle>Reopen {period.name}?</AlertDialogTitle>
                    <AlertDialogDescription>Reopening allows new postings in this date range unless another closed period covers the posting date.</AlertDialogDescription>
                  </AlertDialogHeader>
                  <form className="space-y-3" onSubmit={(event) => {
                    event.preventDefault();
                    const reason = String(new FormData(event.currentTarget).get("reason") ?? "");
                    reopen.mutate({ period, reason });
                  }}>
                    <Label htmlFor="period-reopen-reason">Reason for reopening</Label>
                    <Input id="period-reopen-reason" name="reason" required maxLength={240} />
                    {reopen.error && <p role="alert" className="text-sm text-destructive">{reopen.error.message}</p>}
                    <AlertDialogFooter>
                      <AlertDialogCancel type="button" disabled={reopen.isPending}>Cancel</AlertDialogCancel>
                      <Button type="submit" disabled={reopen.isPending}>Confirm reopen</Button>
                    </AlertDialogFooter>
                  </form>
                </AlertDialogContent>
              </AlertDialog>}
            </div>
          ) : canClose ? (
            <AlertDialog
              open={closing?.id === period.id}
              onOpenChange={(open) => {
                if (close.isPending) return;
                close.reset();
                setClosing(open ? period : null);
              }}
            >
              <AlertDialogTrigger asChild>
                <Button variant="outline">Close period<span className="sr-only"> {period.name}</span></Button>
              </AlertDialogTrigger>
              <AlertDialogContent>
                <AlertDialogHeader>
                  <AlertDialogTitle>Close {period.name}?</AlertDialogTitle>
                  <AlertDialogDescription>
                    CAS will check that the journals balance. Closing blocks new postings dated {period.startDate} through {period.endDate}.
                  </AlertDialogDescription>
                </AlertDialogHeader>
                {close.error && <p role="alert" className="text-sm text-destructive">{close.error.message}</p>}
                <AlertDialogFooter>
                  <AlertDialogCancel disabled={close.isPending}>Cancel</AlertDialogCancel>
                  <Button disabled={close.isPending} onClick={() => close.mutate(period)}>
                    {close.isPending ? "Closing…" : "Confirm close"}
                  </Button>
                </AlertDialogFooter>
              </AlertDialogContent>
            </AlertDialog>
          ) : <span className="text-sm font-medium">Open</span>}
        </div>
      ))}
    </section>
  );
}
