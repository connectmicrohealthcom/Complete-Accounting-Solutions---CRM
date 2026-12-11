import { useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "wouter";
import { ArrowLeft, RefreshCw } from "lucide-react";
import { AccountingDocumentDrafts } from "@/components/accounting/accounting-document-drafts";
import { BankReconciliation } from "@/components/accounting/bank-reconciliation";
import { FinancialStatements } from "@/components/accounting/financial-statements";
import { StaffPayables } from "@/components/accounting/staff-payables";
import { PrepaidLedger } from "@/components/accounting/prepaid-ledger";
import { AccountingAccessSettings, type AccountingAccess } from "@/components/accounting/accounting-access";
import { AccountingAuditHistory } from "@/components/accounting/accounting-audit-history";
import { AccountingPayments } from "@/components/accounting/accounting-payments";
import { AccountingPeriods } from "@/components/accounting/accounting-periods";
import { OpeningBalancePreview } from "@/components/accounting/opening-balance-preview";
import { ManualJournalDialog } from "@/components/accounting/manual-journal-dialog";

const API=import.meta.env.VITE_API_BASE_URL??"";
async function get<T>(path:string, options?:RequestInit):Promise<T>{const r=await fetch(`${API}${path}`,{...options,credentials:"include"});const d=await r.json();if(!r.ok)throw new Error(d.error??"Request failed");return d;}
type Account={id:number;code:string;name:string;type:string;isActive:boolean};
type Journal={entry:{id:number;entryDate:string;description:string;status:string;source:string;referenceType:string|null;referenceId:number|null};lines:Array<{accountId:number;debit:string;credit:string;description?:string}>};
export default function Accounting(){
 const { data: access } = useQuery({
   queryKey: ["accounting", "access"],
   queryFn: () => get<AccountingAccess>("/api/accounting/access"),
 });
 const can = (permission: AccountingAccess["capabilities"][number]) => access?.capabilities.includes(permission) ?? false;
 const [accounts,setAccounts]=useState<Account[]>([]); const [journals,setJournals]=useState<Journal[]>([]);
 const [tb,setTb]=useState<any>(null); const [pl,setPl]=useState<any>(null); const [bs,setBs]=useState<any[]>([]);
 const [ledgerAccount, setLedgerAccount] = useState<{ id: number; code: string; name: string } | null>(null);
 const visibleJournals = ledgerAccount
  ? journals.filter(({ entry, lines }) =>
      (entry.status === "posted" || entry.status === "reversed") &&
      lines.some((line) => line.accountId === ledgerAccount.id))
  : journals;
 const [tab,setTab]=useState("overview"); const [error,setError]=useState("");
 const load=async()=>{try{setError("");const [a,j,t,p,b]=await Promise.all([get<Account[]>("/api/accounting/accounts"),get<Journal[]>("/api/accounting/journals"),get<any>("/api/accounting/trial-balance"),get<any>("/api/accounting/profit-loss"),get<any[]>("/api/accounting/balance-sheet")]);setAccounts(a);setJournals(j);setTb(t);setPl(p);setBs(b);}catch(e){setError(e instanceof Error?e.message:"Unable to load accounting data");}};
 useEffect(()=>{load()},[]);
 return <div className="space-y-6">
  <div className="flex flex-wrap items-center justify-between gap-3"><div><Link href="/finance/reports" className="inline-flex items-center gap-1 text-sm text-muted-foreground"><ArrowLeft className="h-4 w-4"/>Finance reports</Link><h1 className="mt-2 text-3xl font-semibold">Accounting</h1><p className="text-muted-foreground">Double-entry ledger, chart of accounts and financial statements.</p></div><button onClick={load} className="inline-flex items-center gap-2 rounded-md border px-3 py-2 text-sm"><RefreshCw className="h-4 w-4"/>Refresh</button></div>
  {error&&<div className="rounded-md border border-destructive/30 p-3 text-sm text-destructive">{error}</div>}
  <div className="flex flex-wrap gap-2 border-b">{["overview","accounts","journals","documents","payments","banking","statements","periods","opening balances",...(can("manage_prepaid_balances") ? ["prepaid balances"] : []),...(can("manage_staff_payables") ? ["staff payables"] : []),...(can("view_audit") ? ["audit trail"] : []),...(access?.canManage ? ["access"] : [])].map(x=><button key={x} onClick={()=>{setLedgerAccount(null);setTab(x);}} className={`px-4 py-2 text-sm capitalize ${tab===x?"border-b-2 border-primary font-medium":""}`}>{x}</button>)}</div>
  {tab==="overview"&&<div className="grid gap-4 md:grid-cols-3">
   <div className="rounded-xl border p-5"><p className="text-sm text-muted-foreground">Revenue</p><p className="mt-2 text-2xl font-semibold">AED {(pl?.totalRevenue??0).toFixed(2)}</p></div>
   <div className="rounded-xl border p-5"><p className="text-sm text-muted-foreground">Expenses</p><p className="mt-2 text-2xl font-semibold">AED {(pl?.totalExpenses??0).toFixed(2)}</p></div>
   <div className="rounded-xl border p-5"><p className="text-sm text-muted-foreground">Net profit</p><p className="mt-2 text-2xl font-semibold">AED {(pl?.netProfit??0).toFixed(2)}</p></div>
   <div className="rounded-xl border p-5 md:col-span-3"><h2 className="font-semibold">Trial balance</h2><div className="mt-4 overflow-auto"><table className="w-full text-sm"><thead><tr className="border-b text-left"><th className="p-2">Code</th><th className="p-2">Account</th><th className="p-2">Debit</th><th className="p-2">Credit</th><th className="p-2">Balance</th></tr></thead><tbody>{(tb?.accounts??[]).map((a:any)=><tr key={a.id} className="border-b"><td className="p-2">{a.code}</td><td className="p-2"><button type="button" className="text-left underline underline-offset-2" onClick={() => {
     setLedgerAccount({ id: a.id, code: a.code, name: a.name });
     setTab("journals");
   }}>{a.name}<span className="sr-only"> journal activity</span></button></td><td className="p-2">AED {a.debit.toFixed(2)}</td><td className="p-2">AED {a.credit.toFixed(2)}</td><td className="p-2">AED {a.balance.toFixed(2)}</td></tr>)}</tbody></table></div><div className="mt-3 text-sm font-medium">Debits AED {(tb?.totalDebit??0).toFixed(2)} · Credits AED {(tb?.totalCredit??0).toFixed(2)}</div></div>
  </div>}
  {tab==="accounts"&&<div className="rounded-xl border overflow-auto"><table className="w-full text-sm"><thead><tr className="border-b text-left"><th className="p-3">Code</th><th className="p-3">Name</th><th className="p-3">Type</th><th className="p-3">Status</th></tr></thead><tbody>{accounts.map(a=><tr key={a.id} className="border-b"><td className="p-3 font-mono">{a.code}</td><td className="p-3">{a.name}</td><td className="p-3 capitalize">{a.type}</td><td className="p-3">{a.isActive?"Active":"Inactive"}</td></tr>)}</tbody></table></div>}
  {tab==="opening balances" && <OpeningBalancePreview request={get} canPost={can("opening_balances")} onLedgerChange={load} />}
  {tab==="documents" && <AccountingDocumentDrafts request={get} accounts={accounts} onLedgerChange={load}
    canPost={can("post_documents")} canCredit={can("post_credits")} canReverse={can("reverse_documents")} canWriteOff={can("write_off_receivables")} canManageVat={can("manage_vat")} />}
  {tab==="banking" && <BankReconciliation request={get} accounts={accounts} canSettle={can("settle_card_payouts")} canMatch={can("manage_bank_matches")} canSetUp={can("manage_bank_accounts")} canRecord={can("record_bank_transactions")} onLedgerChange={load} />}
  {tab==="payments" && <AccountingPayments request={get} onLedgerChange={load} />}
  {tab==="statements" && <FinancialStatements request={get} />}
  {tab==="periods" && <AccountingPeriods request={get} canReopen={can("reopen_periods")} canClose={can("close_periods")} />}
  {tab==="audit trail" && can("view_audit") && <AccountingAuditHistory request={get} />}
  {tab==="access" && access?.canManage && <AccountingAccessSettings request={get} />}
  {tab==="staff payables" && can("manage_staff_payables") && <StaffPayables request={get} onLedgerChange={load} />}
  {tab==="prepaid balances" && can("manage_prepaid_balances") && <PrepaidLedger request={get} accounts={accounts} onLedgerChange={load} />}
  {tab==="journals"&&<div className="space-y-3">
   <div className="flex flex-wrap items-center justify-end gap-3">
    {ledgerAccount && <div className="mr-auto flex flex-wrap items-center gap-3">
      <h2 className="font-medium">{ledgerAccount.code} · {ledgerAccount.name} journal activity</h2>
      <button type="button" className="text-sm underline underline-offset-2" onClick={() => setLedgerAccount(null)}>Show all journals</button>
    </div>}
    {can("post_manual_journals") && <ManualJournalDialog accounts={accounts} onPost={async (journal) => {
      await get("/api/accounting/journals", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(journal),
      });
      await load();
    }} />}
   </div>
   {ledgerAccount && visibleJournals.length === 0 && <p className="text-sm text-muted-foreground">No posted journal activity for this account.</p>}
   {visibleJournals.map(j=><div key={j.entry.id} className="rounded-xl border p-4"><div className="flex flex-wrap justify-between gap-2"><div><span className="font-medium">#{j.entry.id} · {j.entry.description}</span><p className="text-sm text-muted-foreground">{j.entry.entryDate} · {j.entry.source}{j.entry.referenceType && j.entry.referenceId != null && ` · ${j.entry.referenceType} #${j.entry.referenceId}`}</p></div><span className="text-sm capitalize">{j.entry.status}</span></div><div className="mt-3 overflow-auto"><table className="w-full text-sm"><thead><tr className="text-left text-muted-foreground"><th scope="col">Account</th><th scope="col" className="text-right">Debit</th><th scope="col" className="text-right">Credit</th></tr></thead><tbody>{j.lines.map((l,i)=><tr key={i} className="border-t"><td className="py-2">{accounts.find(a=>a.id===l.accountId)?.code} · {accounts.find(a=>a.id===l.accountId)?.name}</td><td className="py-2 text-right">AED {Number(l.debit).toFixed(2)}</td><td className="py-2 text-right">AED {Number(l.credit).toFixed(2)}</td></tr>)}</tbody></table></div></div>)}</div>}
 </div>;
}