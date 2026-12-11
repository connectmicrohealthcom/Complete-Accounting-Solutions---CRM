import { useState, type FormEvent } from "react";
import { useInfiniteQuery } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";

type AuditEvent = {
  id: number;
  action: string;
  entityType: string;
  entityId: number | null;
  actorId: number | null;
  actorName: string | null;
  createdAt: string;
  reason: string | null;
};
type Page = { events: AuditEvent[]; next: number | null };

const dateFormat = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Dubai" });
const dateTimeFormat = new Intl.DateTimeFormat("en-AE", {
  timeZone: "Asia/Dubai", dateStyle: "medium", timeStyle: "short",
});
const actor = (event: AuditEvent) => event.actorName ?? (event.actorId ? `Staff #${event.actorId}` : "System");

function escapeCsv(value: string | number | null) {
  const text = value == null ? "" : String(value);
  const safe = /^\s*[=+\-@]|^[\t\r\n]/.test(text) ? `'${text}` : text;
  return `"${safe.replaceAll('"', '""')}"`;
}

function exportEvents(events: AuditEvent[]) {
  const rows = events.map((event) => [
    event.id, event.createdAt, actor(event), event.action, event.entityType, event.entityId, event.reason,
  ].map(escapeCsv).join(","));
  const csv = ["Event ID,Time (UTC),Actor,Action,Record type,Record ID,Reason", ...rows].join("\r\n");
  const url = URL.createObjectURL(new Blob([csv], { type: "text/csv;charset=utf-8" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = "CAS-accounting-audit.csv";
  link.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function AccountingAuditHistory({ request }: {
  request: <T>(path: string, options?: RequestInit) => Promise<T>;
}) {
  const [range, setRange] = useState(() => {
    const now = new Date();
    return { from: dateFormat.format(new Date(now.valueOf() - 29 * 86_400_000)), to: dateFormat.format(now) };
  });
  const [error, setError] = useState("");
  const history = useInfiniteQuery({
    queryKey: ["accounting", "audit", range],
    initialPageParam: null as number | null,
    queryFn: ({ pageParam }) => {
      const query = new URLSearchParams(range);
      if (pageParam !== null) query.set("before", String(pageParam));
      return request<Page>(`/api/accounting/audit?${query}`);
    },
    getNextPageParam: (page) => page.next ?? undefined,
  });
  const events = history.data?.pages.flatMap((page) => page.events) ?? [];
  function selectRange(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const from = String(data.get("from") ?? "");
    const to = String(data.get("to") ?? "");
    if (from > to) {
      setError("The start date must be on or before the end date.");
      return;
    }
    setError("");
    setRange({ from, to });
  }

  return <section className="space-y-4" aria-label="Accounting audit history">
    <form className="space-y-3 rounded-xl border p-4" onSubmit={selectRange}>
      <h2 className="font-semibold">Audit history</h2>
      <div className="grid items-end gap-3 sm:grid-cols-[1fr_1fr_auto]">
        <div className="space-y-1"><Label htmlFor="audit-from">From</Label><Input id="audit-from" name="from" type="date" defaultValue={range.from} required /></div>
        <div className="space-y-1"><Label htmlFor="audit-to">Through</Label><Input id="audit-to" name="to" type="date" defaultValue={range.to} required /></div>
        <Button type="submit">Apply dates</Button>
      </div>
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
    </form>
    {history.isPending && <p role="status">Loading audit events…</p>}
    {history.error && <p role="alert" className="text-sm text-destructive">{history.error.message}</p>}
    {history.isSuccess && !events.length && <p className="text-sm text-muted-foreground">No recorded changes in this date range.</p>}
    {!!events.length && <div className="space-y-3 rounded-xl border p-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="text-sm text-muted-foreground">{events.length} events loaded · Dubai time</p>
        <Button variant="outline" onClick={() => exportEvents(events)}>Export loaded events</Button>
      </div>
      <div className="overflow-auto"><table className="w-full text-left text-sm">
        <thead><tr className="border-b"><th scope="col" className="p-2">Date and time</th><th scope="col" className="p-2">Staff</th><th scope="col" className="p-2">Action</th><th scope="col" className="p-2">Record</th></tr></thead>
        <tbody>{events.map((event) => <tr key={event.id} className="border-b">
          <td className="p-2">{dateTimeFormat.format(new Date(event.createdAt))}</td>
          <td className="p-2">{actor(event)}</td>
          <td className="p-2"><span className="capitalize">{event.action.replaceAll("_", " ")}</span>{event.reason && <p className="text-muted-foreground">{event.reason}</p>}</td>
          <td className="p-2 capitalize">{event.entityType.replaceAll("_", " ")}{event.entityId !== null && ` #${event.entityId}`}</td>
        </tr>)}</tbody>
      </table></div>
      {history.hasNextPage && <Button variant="outline" disabled={history.isFetchingNextPage} onClick={() => void history.fetchNextPage()}>Load older events</Button>}
    </div>}
  </section>;
}
