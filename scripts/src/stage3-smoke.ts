import bcrypt from "bcryptjs";
import pg from "pg";

const base=process.env.SMOKE_BASE_URL??"http://127.0.0.1:5001";
let cookie="";
async function request<T=any>(path:string,options:RequestInit={}):Promise<T>{const headers:any={"Content-Type":"application/json",...(options.headers??{})};if(cookie)headers.Cookie=cookie;const r=await fetch(base+path,{...options,headers});const set=r.headers.get("set-cookie");if(set)cookie=set.split(";")[0];const d=await r.json().catch(()=>({}));if(!r.ok)throw new Error(`${path} ${r.status}: ${JSON.stringify(d)}`);return d as T;}
async function main(){
 const email="stage3-admin@completeaccounting.test", password="stage3-ci-password";
 const pool=new pg.Pool({connectionString:process.env.DATABASE_URL});
 const hash=await bcrypt.hash(password,10);
 await pool.query(`INSERT INTO staff (name,email,password_hash,role,is_active) VALUES ('Stage 3 Admin',$1,$2,'admin',true) ON CONFLICT (email) DO UPDATE SET password_hash=EXCLUDED.password_hash,role='admin',is_active=true`,[email,hash]);
 await pool.end();
 await request("/api/auth/login",{method:"POST",body:JSON.stringify({email,password})});
 const accounts=await request<any[]>("/api/accounting/accounts");
 const revenue=accounts.find((a:any)=>a.code==="4000"), cash=accounts.find((a:any)=>a.code==="1000");
 if(!revenue||!cash)throw new Error("Default chart of accounts missing");
 const today=new Date().toISOString().slice(0,10);
 const precision = await fetch(`${base}/api/accounting/journals`, {
   method: "POST",
   headers: { "Content-Type": "application/json", cookie },
   body: JSON.stringify({
     entryDate: today,
     description: "Invalid sub-cent journal",
     lines: [
       { accountId: cash.id, debit: "0.005" },
       { accountId: cash.id, debit: "0.005" },
       { accountId: revenue.id, credit: "0.01" },
     ],
   }),
 });
 if (precision.status !== 400) throw new Error("Manual journals must reject sub-cent line amounts");
 await request("/api/accounting/journals", {
   method: "POST",
   body: JSON.stringify({
     entryDate: today,
     description: "Exact decimal journal",
     lines: [
       { accountId: cash.id, debit: "0.10" },
       { accountId: cash.id, debit: "0.20" },
       { accountId: revenue.id, credit: "0.30" },
     ],
   }),
 });
 const journal=await request<any>("/api/accounting/journals",{method:"POST",body:JSON.stringify({entryDate:today,description:"Stage 3 smoke journal",source:"stage3-smoke",lines:[{accountId:cash.id,debit:100,credit:0},{accountId:revenue.id,debit:0,credit:100}]})});
 const journals=await request<any[]>("/api/accounting/journals?status=posted");
 if(!journals.some((j:any)=>j.entry.id===journal.id))throw new Error("Posted journal not visible");
 const tb=await request<any>("/api/accounting/trial-balance");
 if(Math.abs(tb.totalDebit-tb.totalCredit)>0.005)throw new Error("Trial balance does not balance");
 const pl=await request<any>("/api/accounting/profit-loss");
 if(typeof pl.netProfit!=="number")throw new Error("P&L unavailable");
 const expense = accounts.find((a: any) => a.code === "6000");
 const historicalDate = "2000-01-02";
 const historical = await request<{ id: number }>("/api/accounting/journals", {
   method: "POST",
   body: JSON.stringify({
     entryDate: historicalDate,
     description: "Stage 3 historical revenue",
     lines: [{ accountId: cash.id, debit: 100 }, { accountId: revenue.id, credit: 100 }],
   }),
 });
 await request("/api/accounting/journals", {
   method: "POST",
   body: JSON.stringify({
     entryDate: historicalDate,
     description: "Stage 3 historical expense",
     lines: [{ accountId: expense.id, debit: 30 }, { accountId: cash.id, credit: 30 }],
   }),
 });
 const reversalPath = `${base}/api/accounting/journals/${historical.id}/reverse`;
 const reversals = await Promise.all([
   fetch(reversalPath, { method: "POST", headers: { cookie } }),
   fetch(reversalPath, { method: "POST", headers: { cookie } }),
 ]);
 if (reversals.map((response) => response.status).sort().join(",") !== "201,409") {
   throw new Error("A journal must have exactly one successful reversal");
 }

 const range = `from=${historicalDate}&to=${historicalDate}`;
 const historicalProfit = await request<{ netProfit: number }>(`/api/accounting/profit-loss?${range}`);
 if (historicalProfit.netProfit !== 70) throw new Error("Historical profit must subtract expenses and retain the original posting");
 const historicalBalance = await request<Array<{ code: string; balance: number }>>(`/api/accounting/balance-sheet?to=${historicalDate}`);
 if (historicalBalance.find((account) => account.code === "1000")?.balance !== 70) {
   throw new Error("The balance sheet must reflect the journal before its reversal date");
 }
 const emptyRange = await request<{ accounts: unknown[]; totalDebit: number; totalCredit: number }>(
   "/api/accounting/trial-balance?from=1999-01-01&to=1999-01-01",
 );
 if (emptyRange.accounts.length !== accounts.length || emptyRange.totalDebit !== 0 || emptyRange.totalCredit !== 0) {
   throw new Error("The trial balance must include all accounts and apply the date range to every journal line");
 }
 const completeRange = await request<{ netProfit: number }>(`/api/accounting/profit-loss?from=${historicalDate}&to=${today}`);
 const currentRange = await request<{ netProfit: number }>(`/api/accounting/profit-loss?from=${today}&to=${today}`);
 if (Math.abs(completeRange.netProfit - currentRange.netProfit - 70) > 0.005) {
   throw new Error("Periods must reconcile across reversal dates");
 }
 const period=await request<any>("/api/accounting/periods",{method:"POST",body:JSON.stringify({name:`Stage3 Smoke ${Date.now()}`,startDate:today,endDate:today})});
 const closed=await request<any>(`/api/accounting/periods/${period.id}/close`,{method:"POST"});
 if(closed.status!=="closed")throw new Error("Accounting period did not close");
 await request("/api/auth/logout",{method:"POST"});
 console.log("STAGE3_SMOKE_PASS");
}
main().catch(e=>{console.error(e);process.exit(1);});
