import { useState, type FormEvent } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";

export async function prepaidRequest<T>(path: string, options?: RequestInit): Promise<T> {
  const result = await fetch(`${import.meta.env.VITE_API_BASE_URL ?? ""}${path}`, { ...options, credentials: "include" });
  const data = await result.json();
  if (!result.ok) throw new Error(data.error ?? "Request failed");
  return data;
}

export function PrepaidExpiry({ kind, id, previousExpiryDate, invalidate }: {
  kind: "membership" | "gift_card";
  id: number;
  previousExpiryDate: string;
  invalidate: ReadonlyArray<readonly unknown[]>;
}) {
  const client = useQueryClient();
  const [open, setOpen] = useState(false);
  const save = useMutation({
    mutationFn: (fields: Record<string, FormDataEntryValue>) =>
      prepaidRequest(`/api/accounting/prepaid/${kind}/${id}/extend`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...fields, previousExpiryDate }),
      }),
    onSuccess: async () => {
      await Promise.all(invalidate.map((queryKey) => client.invalidateQueries({ queryKey })));
      setOpen(false);
    },
  });
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    save.mutate(Object.fromEntries(new FormData(event.currentTarget)));
  }
  return <Dialog open={open} onOpenChange={(next) => { if (!save.isPending) { save.reset(); setOpen(next); } }}>
    <DialogTrigger asChild><Button size="sm" variant="ghost">Extend</Button></DialogTrigger>
    <DialogContent>
      <DialogHeader>
        <DialogTitle>Extend {kind === "membership" ? "membership" : "gift card"} expiry</DialogTitle>
        <DialogDescription>Current expiry {previousExpiryDate}. Choose a later date and record the reason.</DialogDescription>
      </DialogHeader>
      <form className="space-y-3" onSubmit={submit}>
        <fieldset className="space-y-2" disabled={save.isPending}>
          <label className="space-y-1 text-sm">New expiry date<Input name="expiryDate" type="date" required /></label>
          <label className="space-y-1 text-sm">Reason<Input name="reason" required maxLength={240} /></label>
        </fieldset>
        {save.error && <p role="alert" className="text-sm text-destructive">{save.error.message}</p>}
        <DialogFooter><Button type="submit" disabled={save.isPending}>Save expiry</Button></DialogFooter>
      </form>
    </DialogContent>
  </Dialog>;
}
