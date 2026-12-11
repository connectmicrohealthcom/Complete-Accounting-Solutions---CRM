import { useRef, useState, type FormEvent } from "react";
import { useInfiniteQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { getListProductsQueryKey } from "@workspace/api-client-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";

type Product = { id: number; name: string; stockQuantity: number };
type Move = { id: number; date: string; reason: string; note: string | null; before: number; after: number };
type Page = { product: Product; movements: Move[]; next: number | null };
const reasons = {
  receive: "Received stock", service_use: "Used in a service", return_to_stock: "Returned to stock",
  supplier_return: "Returned to supplier", damage: "Damaged or expired", shortage: "Missing stock", stocktake: "Stock count",
};
const historyNames: Record<string, string> = {
  ...reasons, opening: "Opening quantity", quantity_edit: "Product quantity edit", legacy_adjustment: "Stock adjustment", sale: "Sale",
};

export async function inventoryRequest<T>(path: string, options?: RequestInit): Promise<T> {
  const response = await fetch(`${import.meta.env.VITE_API_BASE_URL ?? ""}${path}`, { ...options, credentials: "include" });
  const body = await response.json();
  if (!response.ok) throw new Error(body.error ?? "Could not load stock activity.");
  return body;
}

export function InternalStock({ product }: { product: Product }) {
  const client = useQueryClient();
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState("service_use");
  const [formKey, setFormKey] = useState(0);
  const last = useRef<{ fields: string; key: string } | null>(null);
  const url = `/api/products/${product.id}/internal-stock`;
  const key = ["internal-stock", product.id] as const;
  const history = useInfiniteQuery({
    queryKey: key, enabled: open, initialPageParam: null as number | null,
    queryFn: ({ pageParam }) => inventoryRequest<Page>(pageParam ? `${url}?before=${pageParam}` : url),
    getNextPageParam: (page) => page.next ?? undefined,
  });
  const save = useMutation({
    mutationFn: (body: object) => inventoryRequest(url, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
    }),
    onSuccess: async () => {
      last.current = null;
      setFormKey((key) => key + 1);
      await Promise.all([
        client.invalidateQueries({ queryKey: key }),
        client.invalidateQueries({ queryKey: [getListProductsQueryKey()[0]] }),
      ]);
    },
  });
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = Object.fromEntries(new FormData(event.currentTarget));
    const data = JSON.stringify({ ...fields, reason });
    if (last.current?.fields !== data) last.current = { fields: data, key: crypto.randomUUID() };
    save.mutate({ ...fields, reason, quantity: Number(fields.quantity), requestKey: last.current.key });
  }
  const rows = history.data?.pages.flatMap((page) => page.movements) ?? [];

  return <Dialog open={open} onOpenChange={(value) => { if (!save.isPending) setOpen(value); }}>
    <DialogTrigger asChild><Button type="button" size="sm" variant="ghost">Stock activity</Button></DialogTrigger>
    <DialogContent className="max-h-[85vh] overflow-auto">
      <DialogHeader>
        <DialogTitle>{product.name} stock activity</DialogTitle>
        <DialogDescription>{history.data?.pages[0].product.stockQuantity ?? product.stockQuantity} units on hand</DialogDescription>
      </DialogHeader>
      <form key={formKey} className="space-y-3" onSubmit={submit}>
        <fieldset disabled={save.isPending} className="grid gap-3 sm:grid-cols-2">
          <label className="space-y-1 text-sm">Reason
            <select value={reason} onChange={(event) => setReason(event.target.value)} className="h-10 w-full rounded-md border border-input bg-background px-2">
              {Object.entries(reasons).map(([value, text]) => <option key={value} value={value}>{text}</option>)}
            </select>
          </label>
          <label className="space-y-1 text-sm">{reason === "stocktake" ? "Units counted" : "Units"}
            <Input name="quantity" type="number" min={reason === "stocktake" ? 0 : 1} step="1" required />
          </label>
          <label className="space-y-1 text-sm">Date<Input name="date" type="date" defaultValue={new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Dubai" }).format(new Date())} required /></label>
          <label className="space-y-1 text-sm">Note or reference<Input name="note" maxLength={180} required /></label>
        </fieldset>
        {save.error && <p role="alert" className="text-sm text-destructive">{save.error.message}</p>}
        {save.isSuccess && <p role="status" className="text-sm">Stock movement saved.</p>}
        <Button type="submit" disabled={save.isPending}>Save movement</Button>
      </form>
      <div className="space-y-2">
        <h3 className="font-medium">Movement history</h3>
        {history.isPending && <p role="status" className="text-sm">Loading history…</p>}
        {history.error && <p role="alert" className="text-sm text-destructive">{history.error.message}</p>}
        {history.isSuccess && !rows.length && <p className="text-sm text-muted-foreground">No tracked movements yet.</p>}
        {rows.map((row) => <div className="border-t pt-2 text-sm" key={row.id}>
          <p>{row.date} · {historyNames[row.reason] ?? row.reason} · {row.before} → {row.after} units</p>
          {row.note && <p className="text-muted-foreground">{row.note}</p>}
        </div>)}
        {history.hasNextPage && <Button variant="outline" disabled={history.isFetchingNextPage} onClick={() => void history.fetchNextPage()}>Load older movements</Button>}
      </div>
    </DialogContent>
  </Dialog>;
}
