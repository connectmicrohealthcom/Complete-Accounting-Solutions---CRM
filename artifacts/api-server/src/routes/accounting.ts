import { Router, type IRouter } from "express";
import { and, desc, eq, gte, inArray, lte, sql } from "drizzle-orm";
import { db, accountingPaymentsTable, accountsTable, accountingPeriodsTable, journalEntriesTable, journalLinesTable, taxCodesTable, bankAccountsTable, bankTransactionsTable, paymentAllocationsTable, counterpartiesTable, accountingAuditLogTable } from "@workspace/db";
import { audit, isCalendarDate, assertOpenPeriod, CLOSED_PERIOD_MESSAGE, lockPeriodClosing, parseLedgerAmount, postSaleTx, postExpenseTx, ensureDefaultAccounts } from "../services/accounting";

import { previewOpeningBalances } from "../services/opening-balances";

import { canApprovePayment, guardPaymentJournalReversal, lockPaymentSource, PaymentError, rejectLegacyControlAllocation } from "../services/accounting-payments";

const router: IRouter = Router();

function amount(value: unknown) { const n = Number(value); if (!Number.isFinite(n) || n < 0) throw new Error("INVALID_AMOUNT"); return n.toFixed(2); }
function validateDate(value: unknown) { if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) throw new Error("INVALID_DATE"); return value; }



router.get("/accounting/accounts", async (_req,res) => {
  await db.transaction(tx => ensureDefaultAccounts(tx));
  res.json(await db.select().from(accountsTable).orderBy(accountsTable.code));
});

router.post("/accounting/accounts", async (req,res) => {
  const { code, name, type, parentId } = req.body;
  if (!/^\d{3,8}$/.test(String(code ?? "")) || !name || !["asset","liability","equity","revenue","expense"].includes(type)) { res.status(400).json({error:"Valid code, name and account type are required"}); return; }
  const [row] = await db.insert(accountsTable).values({code:String(code),name:String(name),type,parentId:parentId ? Number(parentId) : null}).returning();
  res.status(201).json(row);
});

router.post("/accounting/opening-balances/preview", async (req, res) => {
  const { csv } = req.body ?? {};
  if (typeof csv !== "string" || Buffer.byteLength(csv, "utf8") > 48_000) {
    res.status(400).json({ error: "Provide a CSV of up to 48 KB." });
    return;
  }

  const accounts = await db.select({
    code: accountsTable.code,
    name: accountsTable.name,
    isActive: accountsTable.isActive,
  }).from(accountsTable);
  try {
    res.json(previewOpeningBalances(csv, accounts));
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    res.status(400).json({ error: error.message });
  }
});

router.get("/accounting/journals", async (req,res) => {
  const { from, to, status } = req.query as Record<string,string>;
  const conditions:any[]=[];
  if(from) conditions.push(gte(journalEntriesTable.entryDate, from));
  if(to) conditions.push(lte(journalEntriesTable.entryDate, to));
  if(status) conditions.push(eq(journalEntriesTable.status,status as any));
  const rows=await db.select().from(journalEntriesTable).where(conditions.length?and(...conditions):undefined).orderBy(desc(journalEntriesTable.entryDate),desc(journalEntriesTable.id));
  const result=await Promise.all(rows.map(async e=>({entry:e,lines:await db.select().from(journalLinesTable).where(eq(journalLinesTable.journalEntryId,e.id))})));
  res.json(result);
});

router.post("/accounting/journals", async (req,res) => {
  const { entryDate, description, lines, source="manual" }=req.body;
  try{
    const date=validateDate(entryDate);
    if(typeof description !== "string" || !description.trim() || !Array.isArray(lines) || lines.length<2) throw new Error("INVALID_JOURNAL");
    let debits = 0n;
    let credits = 0n;
    const parsed = lines.map((line) => {
      if (!line || typeof line !== "object") throw new Error("INVALID_JOURNAL");
      const accountId = Number(line.accountId);
      const debit = parseLedgerAmount(line.debit);
      const credit = parseLedgerAmount(line.credit);
      if (!debit || !credit || !Number.isSafeInteger(accountId) || accountId <= 0 || (debit.minorUnits === 0n) === (credit.minorUnits === 0n)) {
        throw new Error("INVALID_JOURNAL");
      }
      debits += debit.minorUnits;
      credits += credit.minorUnits;
      return { accountId, description: line.description, debit: debit.decimal, credit: credit.decimal, taxCode: line.taxCode ?? null };
    });
    if (debits !== credits) throw new Error("JOURNAL_NOT_BALANCED");
    const result=await db.transaction(async tx=>{
      await assertOpenPeriod(tx,date);
      const accountIds = [...new Set(parsed.map((line) => line.accountId))];
      const activeAccounts = await tx.select({ id: accountsTable.id }).from(accountsTable)
        .where(and(inArray(accountsTable.id, accountIds), eq(accountsTable.isActive, true)));
      if (activeAccounts.length !== accountIds.length) throw new Error("INVALID_JOURNAL_ACCOUNT");
      const [entry]=await tx.insert(journalEntriesTable).values({entryDate:date,description:description.trim(),source:String(source),createdBy:(req as any).session?.staffId??null}).returning();
      await tx.insert(journalLinesTable).values(parsed.map(l=>({...l,journalEntryId:entry.id})));
      await audit(tx,"create","journal_entry",entry.id,null,{entry,lines:parsed},(req as any).session?.staffId);
      return entry;
    });
    res.status(201).json(result);
  }catch(e){const m=e instanceof Error?e.message:"";const map:any={ACCOUNTING_PERIOD_CLOSED:[409,CLOSED_PERIOD_MESSAGE],JOURNAL_NOT_BALANCED:[400,"Journal entry must balance debits and credits"],INVALID_JOURNAL:[400,"Enter a description and at least two debit or credit lines with up to two decimal places"],INVALID_JOURNAL_ACCOUNT:[400,"Select an active account for each journal line"],INVALID_DATE:[400,"Invalid accounting date"]};if(map[m]){res.status(map[m][0]).json({error:map[m][1]});return;}throw e;}
});

router.post("/accounting/post-sale/:id", async(req,res)=>{
  try{const id=await db.transaction(tx=>postSaleTx(tx,Number(req.params.id),(req as any).session?.staffId));res.status(201).json({journalEntryId:id});}
  catch (error) {
    const message = error instanceof Error ? error.message : "Unable to post sale";
    if (message === "ACCOUNTING_PERIOD_CLOSED") {
      res.status(409).json({ error: CLOSED_PERIOD_MESSAGE });
      return;
    }
    res.status(400).json({ error: message });
  }
});
router.post("/accounting/post-expense/:id", async(req,res)=>{
  try{const id=await db.transaction(tx=>postExpenseTx(tx,Number(req.params.id),(req as any).session?.staffId));res.status(201).json({journalEntryId:id});}
  catch (error) {
    const message = error instanceof Error ? error.message : "Unable to post expense";
    if (message === "ACCOUNTING_PERIOD_CLOSED") {
      res.status(409).json({ error: CLOSED_PERIOD_MESSAGE });
      return;
    }
    res.status(400).json({ error: message });
  }
});

router.post("/accounting/journals/:id/reverse", async(req,res)=>{
  try{
    const id=Number(req.params.id);
    const result=await db.transaction(async tx=>{
      const [original]=await tx.select().from(journalEntriesTable).where(eq(journalEntriesTable.id,id)).for("update");
      if(!original || original.status!=="posted") throw new Error("JOURNAL_NOT_POSTED");
      const actor = req.session.staffId!;
      let linkedPayment: typeof accountingPaymentsTable.$inferSelect | undefined;
      if (original.referenceType === "accounting_payment") {
        const [payment] = await tx.select().from(accountingPaymentsTable)
          .where(eq(accountingPaymentsTable.postingId, id));
        if (!payment || payment.status !== "approved") throw new PaymentError("Only the original approved payment journal can be reversed.");
        if (!await canApprovePayment(tx, actor, req.session.role)) throw new PaymentError("You do not have payment approval permission.", 403);
        await lockPaymentSource(tx, payment.sourceLineId);
        const matched = await tx.execute(sql`
          SELECT bank.id FROM bank_transactions bank JOIN journal_lines line ON line.id = bank.matched_journal_line_id
          WHERE line.journal_entry_id = ${id} AND bank.reconciliation_status = 'reconciled' LIMIT 1
        `);
        if (matched.rows.length) throw new PaymentError("Resolve the bank reconciliation before reversing this payment.");
        linkedPayment = payment;
      } else {
        await guardPaymentJournalReversal(tx, id);
      }
      const entryDate = new Date().toISOString().slice(0, 10);
      await assertOpenPeriod(tx, entryDate);
      const lines=await tx.select().from(journalLinesTable).where(eq(journalLinesTable.journalEntryId,id));
      const [reversal]=await tx.insert(journalEntriesTable).values({
        entryDate,description:`Reversal of #${id}`,
        referenceType:original.referenceType,referenceId:original.referenceId,status:"posted",reversalOfId:id,source:"reversal",createdBy:(req as any).session?.staffId??null,
      }).returning();
      await tx.insert(journalLinesTable).values(lines.map(l=>({journalEntryId:reversal.id,accountId:l.accountId,counterpartyId:l.counterpartyId,description:`Reversal of #${id}`,debit:l.credit,credit:l.debit,taxCode:l.taxCode})));
      await tx.update(journalEntriesTable).set({status:"reversed"}).where(eq(journalEntriesTable.id,id));
      if (linkedPayment) {
        const [updated] = await tx.update(accountingPaymentsTable).set({ status: "reversed" })
          .where(eq(accountingPaymentsTable.id, linkedPayment.id)).returning();
        await audit(tx, "reverse", "accounting_payment", linkedPayment.id, linkedPayment, updated, actor);
      }
      await audit(tx,"reverse","journal_entry",id,original,reversal,(req as any).session?.staffId);
      return reversal;
    });
    res.status(201).json(result);
  }catch(e){res.status(e instanceof PaymentError ? e.status : 409).json({error:e instanceof Error && e.message === "ACCOUNTING_PERIOD_CLOSED" ? CLOSED_PERIOD_MESSAGE : e instanceof Error ? e.message : "Unable to reverse journal"});}
});

router.get("/accounting/trial-balance", async(req,res)=>{
  const {from,to}=req.query as Record<string,string>;
  const rows=await db.execute(sql`
    SELECT a.id, a.code, a.name, a.type, COALESCE(totals.debit, 0) debit, COALESCE(totals.credit, 0) credit
    FROM accounts a
    LEFT JOIN (
      SELECT jl.account_id, SUM(jl.debit) debit, SUM(jl.credit) credit
      FROM journal_lines jl JOIN journal_entries je ON je.id = jl.journal_entry_id
      WHERE je.status IN ('posted', 'reversed')
        AND je.entry_date >= COALESCE(${from??null}::date, '1900-01-01')
        AND je.entry_date <= COALESCE(${to??null}::date, '2999-12-31')
      GROUP BY jl.account_id
    ) totals ON totals.account_id = a.id
    ORDER BY a.code
  `);
  const accounts=(rows.rows as any[]).map(r=>({...r,debit:Number(r.debit),credit:Number(r.credit),balance:Number(r.debit)-Number(r.credit)}));
  res.json({accounts,totalDebit:accounts.reduce((s,r)=>s+r.debit,0),totalCredit:accounts.reduce((s,r)=>s+r.credit,0)});
});

router.get("/accounting/profit-loss", async(req,res)=>{
  const {from,to}=req.query as Record<string,string>;
  const rows=await db.execute(sql`
    SELECT a.code,a.name,a.type,COALESCE(SUM(jl.credit-jl.debit),0) amount
    FROM accounts a JOIN journal_lines jl ON jl.account_id=a.id JOIN journal_entries je ON je.id=jl.journal_entry_id
    WHERE je.status IN ('posted', 'reversed') AND a.type IN ('revenue','expense')
      AND je.entry_date >= COALESCE(${from??null}::date,'1900-01-01') AND je.entry_date <= COALESCE(${to??null}::date,'2999-12-31')
    GROUP BY a.id ORDER BY a.code
  `);
  const revenue=(rows.rows as any[]).filter(r=>r.type==="revenue").map(r=>({...r,amount:Number(r.amount)}));
  const expenses=(rows.rows as any[]).filter(r=>r.type==="expense").map(r=>({...r,amount:-Number(r.amount)}));
  const totalRevenue = revenue.reduce((sum, row) => sum + row.amount, 0);
  const totalExpenses = expenses.reduce((sum, row) => sum + row.amount, 0);
  res.json({ revenue, expenses, totalRevenue, totalExpenses, netProfit: totalRevenue - totalExpenses });
});

router.get("/accounting/balance-sheet", async(req,res)=>{
  const {to}=req.query as Record<string,string>;
  const rows=await db.execute(sql`
    SELECT a.code,a.name,a.type,COALESCE(SUM(jl.debit-jl.credit),0) balance
    FROM accounts a JOIN journal_lines jl ON jl.account_id=a.id JOIN journal_entries je ON je.id=jl.journal_entry_id
    WHERE je.status IN ('posted', 'reversed') AND a.type IN ('asset','liability','equity')
      AND je.entry_date <= COALESCE(${to??null}::date,'2999-12-31')
    GROUP BY a.id ORDER BY a.code
  `);
  res.json((rows.rows as any[]).map(r=>({...r,balance:Number(r.balance)})));
});

router.get("/accounting/tax-codes", async(_req,res)=>{
  await db.transaction(tx=>ensureDefaultAccounts(tx));
  res.json(await db.select().from(taxCodesTable).orderBy(taxCodesTable.code));
});

router.post("/accounting/tax-codes", async(req,res)=>{
  const {code,name,rate,outputAccountId,inputAccountId}=req.body;
  if(!code||!name||rate==null||Number(rate)<0){res.status(400).json({error:"Valid tax code, name and rate are required"});return;}
  const [row]=await db.insert(taxCodesTable).values({code,name,rate:String(rate),outputAccountId:outputAccountId?Number(outputAccountId):null,inputAccountId:inputAccountId?Number(inputAccountId):null}).returning();
  res.status(201).json(row);
});



router.post("/accounting/periods", async (req, res) => {
  const { name, startDate, endDate } = req.body;
  if (typeof name !== "string" || !name.trim() ||
      !isCalendarDate(startDate) || !isCalendarDate(endDate) || startDate > endDate) {
    res.status(400).json({ error: "Enter a name and a valid start and end date." });
    return;
  }
  const [row] = await db.insert(accountingPeriodsTable)
    .values({ name: name.trim(), startDate, endDate })
    .onConflictDoNothing({ target: accountingPeriodsTable.name })
    .returning();
  if (!row) {
    res.status(409).json({ error: "A period with that name already exists." });
    return;
  }
  res.status(201).json(row);
});

router.get("/accounting/periods", async (_req, res) => {
  res.json(await db.select().from(accountingPeriodsTable).orderBy(desc(accountingPeriodsTable.startDate)));
});

router.post("/accounting/periods/:id/close", async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id < 1 || id > 2147483647) {
    res.status(400).json({ error: "Invalid accounting period." });
    return;
  }

  const result = await db.transaction(async (tx) => {
    await lockPeriodClosing(tx);
    const [period] = await tx.select().from(accountingPeriodsTable).where(eq(accountingPeriodsTable.id, id));
    if (!period) return { status: 404, body: { error: "Accounting period not found." } };
    if (period.status === "closed") return { status: 409, body: { error: "Accounting period is already closed." } };

    const invalid = await tx.execute(sql`
      SELECT entry.id
      FROM journal_entries entry
      LEFT JOIN journal_lines line ON line.journal_entry_id = entry.id
      WHERE entry.entry_date BETWEEN ${period.startDate} AND ${period.endDate}
        AND entry.status IN ('posted', 'reversed')
      GROUP BY entry.id
      HAVING COUNT(line.id) < 2 OR SUM(line.debit) <> SUM(line.credit)
      ORDER BY entry.id
      LIMIT 1
    `);
    if (invalid.rows.length) {
      return { status: 409, body: { error: `Journal #${invalid.rows[0].id} must balance and have at least two lines before closing.` } };
    }

    const actorId = req.session?.staffId;
    const [closed] = await tx.update(accountingPeriodsTable)
      .set({ status: "closed", closedAt: new Date(), closedBy: actorId ?? null })
      .where(eq(accountingPeriodsTable.id, id)).returning();
    await audit(tx, "close", "accounting_period", id, period, closed, actorId);
    return { status: 200, body: closed };
  });

  res.status(result.status).json(result.body);
});

router.post("/accounting/bank-accounts",async(req,res)=>{
  const {name,accountId,currency="AED"}=req.body;if(!name||!accountId){res.status(400).json({error:"name and accountId required"});return;}
  const [row]=await db.insert(bankAccountsTable).values({name,accountId:Number(accountId),currency}).returning();res.status(201).json(row);
});
router.get("/accounting/bank-accounts",async(_req,res)=>res.json(await db.select().from(bankAccountsTable)));
router.post("/accounting/bank-transactions",async(req,res)=>{
  const {bankAccountId,transactionDate,description,amount:rawAmount,reference}=req.body;
  try{const [row]=await db.insert(bankTransactionsTable).values({bankAccountId:Number(bankAccountId),transactionDate:validateDate(transactionDate),description,amount:amount(rawAmount),reference}).returning();res.status(201).json(row);}
  catch(e){res.status(400).json({error:e instanceof Error?e.message:"Invalid bank transaction"});}
});
router.get("/accounting/bank-transactions",async(req,res)=>{
  const {bankAccountId,status}=req.query as Record<string,string>;const conditions:any[]=[];
  if(bankAccountId)conditions.push(eq(bankTransactionsTable.bankAccountId,Number(bankAccountId)));if(status)conditions.push(eq(bankTransactionsTable.reconciliationStatus,status as any));
  res.json(await db.select().from(bankTransactionsTable).where(conditions.length?and(...conditions):undefined).orderBy(desc(bankTransactionsTable.transactionDate)));
});
router.post("/accounting/bank-transactions/:id/reconcile",async(req,res)=>{
  const id=Number(req.params.id), journalLineId=Number(req.body.journalLineId);
  const [line]=await db.select().from(journalLinesTable).where(eq(journalLinesTable.id,journalLineId));
  if(!line){res.status(404).json({error:"Journal line not found"});return;}
  const [row]=await db.update(bankTransactionsTable).set({reconciliationStatus:"reconciled",matchedJournalLineId:journalLineId}).where(eq(bankTransactionsTable.id,id)).returning();
  if(!row){res.status(404).json({error:"Bank transaction not found"});return;}res.json(row);
});

router.post("/accounting/counterparties",async(req,res)=>{
  const {type,name,clientId}=req.body;if(!["customer","vendor","other"].includes(type)||!name){res.status(400).json({error:"type and name required"});return;}
  const [row]=await db.insert(counterpartiesTable).values({type,name,clientId:clientId?Number(clientId):null}).returning();res.status(201).json(row);
});
router.post("/accounting/payment-allocations",async(req,res)=>{
  const {counterpartyId,journalLineId,allocatedAmount}=req.body;
  try {
    await rejectLegacyControlAllocation(db, Number(journalLineId));
    const [row] = await db.insert(paymentAllocationsTable).values({
      counterpartyId: Number(counterpartyId), journalLineId: Number(journalLineId), allocatedAmount: amount(allocatedAmount),
    }).returning();
    res.status(201).json(row);
  } catch (error) {
    if (!(error instanceof PaymentError)) throw error;
    res.status(error.status).json({ error: error.message });
  }
});

export default router;
