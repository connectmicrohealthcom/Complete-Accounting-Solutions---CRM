import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import {
  accountingPrepaidBalancesTable as balances, accountingPrepaidMovementsTable as movements,
  accountsTable, clientsTable, giftCardsTable, walletTransactionsTable, db,
  journalEntriesTable as journals, journalLinesTable as lines,
} from "@workspace/db";
import { assertOpenPeriod, audit, parseLedgerAmount, type AccountingTransaction } from "./accounting";
import { PaymentError, paymentFundsAccounts } from "./accounting-payments";
import { formatMoney } from "./document-vat";
import { salonDate, salonPrepaidEnabled } from "./salon-prepaid";

type MovementInput = { id: number; date: string; reason: string } & (
  | { mode: "manual"; movement: "use" | "refund" | "expiry"; actor: number; amount: bigint; requestKey: string; accountId: number }
  | { mode: "automatic"; movement: "expiry"; actor?: undefined }
);

export async function postPrepaidMovement(input: MovementInput) {
  const { id, date, movement, reason, actor } = input;
  const description = `Prepaid ${movement} · ${reason}`;
  return db.transaction(async (tx) => {
    const [source] = await tx.select({ kind: balances.kind, operationalSaleId: balances.operationalSaleId }).from(balances).where(eq(balances.id, id));
    let gift: typeof giftCardsTable.$inferSelect | undefined;
    let wallet: string | undefined;
    if (source?.kind === "gift_card" && source.operationalSaleId !== null) {
      const [owner] = await tx.select({ clientId: giftCardsTable.clientId }).from(giftCardsTable).where(eq(giftCardsTable.id, source.operationalSaleId));
      if (!owner) throw new PaymentError("The linked gift card is missing.");
      const [client] = await tx.select({ walletBalance: clientsTable.walletBalance }).from(clientsTable).where(eq(clientsTable.id, owner.clientId)).for("update");
      [gift] = await tx.select().from(giftCardsTable).where(eq(giftCardsTable.id, source.operationalSaleId)).for("update");
      if (!client || !gift) throw new PaymentError("The linked gift card or wallet is missing.");
      wallet = client.walletBalance;
    }
    const [balance] = await tx.select({ date: journals.entryDate, status: journals.status })
      .from(balances).innerJoin(journals, eq(journals.id, balances.journalEntryId))
      .where(eq(balances.id, id)).for("update", { of: journals });
    if (!balance) throw new PaymentError("Prepaid balance not found.", 404);
    if (input.mode === "manual") {
      const { requestKey, amount, accountId } = input;
      const value = formatMoney(amount);
      await tx.execute(sql`SELECT pg_advisory_xact_lock(1128354567, hashtext(${requestKey.toLowerCase()}))`);
      const [prior] = await tx.select({ record: movements, date: journals.entryDate, description: journals.description, actor: journals.createdBy })
        .from(movements).innerJoin(journals, eq(journals.id, movements.journalEntryId)).where(eq(movements.requestKey, requestKey));
      if (prior) {
        const [credit] = await tx.select({ id: lines.accountId }).from(lines)
          .where(and(eq(lines.journalEntryId, prior.record.journalEntryId), sql`${lines.credit} > 0`));
        if (prior.actor === actor && prior.record.balanceId === id && prior.record.movement === movement &&
            prior.date === date && prior.description === description && prior.record.amount === value && credit?.id === accountId) {
          return { status: 200, id: prior.record.id };
        }
        throw new PaymentError("This request key already belongs to another prepaid change.");
      }
    }
    // Read after locking the source journal so a concurrent extension is visible.
    const [record] = await tx.select().from(balances).where(eq(balances.id, id));
    const due = record.expiryDate !== null && date > record.expiryDate;
    const active = balance.status === "posted" && date >= balance.date;
    if (input.mode === "automatic" && (!active || !due || record.operationalSaleId === null)) return null;
    if (!active) throw new PaymentError("Choose an active balance and a date after receipt.");
    if (movement === "expiry" && !due) throw new PaymentError("Record an expiry after the agreed expiry date.");
    if (movement === "use" && due) throw new PaymentError("This balance was past its expiry date when used.");
    const [usage] = await tx.select({ used: sql<string>`COALESCE(SUM(${movements.amount}), 0)` }).from(movements)
      .innerJoin(journals, eq(journals.id, movements.journalEntryId))
      .where(and(eq(movements.balanceId, id), eq(journals.status, "posted")));
    const remaining = parseLedgerAmount(record.originalAmount)!.minorUnits - parseLedgerAmount(usage.used)!.minorUnits;
    if (input.mode === "automatic" && remaining <= 0n) return null;
    const amount = input.mode === "automatic" ? remaining : input.amount;
    const value = formatMoney(amount);
    if (amount > remaining) throw new PaymentError("This amount exceeds the outstanding prepaid balance.");
    if (record.operationalSaleId !== null && record.kind !== "deposit" && (movement === "use" || amount !== remaining)) {
      throw new PaymentError("Record use from the salon workflow. A refund or expiry here closes the remaining balance.");
    }
    if (movement === "expiry" && amount !== remaining) throw new PaymentError("Record expiry for the full remaining balance.");
    await assertOpenPeriod(tx, date);
    const [account] = await tx.select().from(accountsTable).where(and(
      input.mode === "automatic" ? eq(accountsTable.code, "4100") : eq(accountsTable.id, input.accountId),
      eq(accountsTable.isActive, true),
    ));
    const accountId = account?.id;
    const valid = movement === "refund"
      ? (await paymentFundsAccounts(tx)).some((funds) => funds.id === accountId && funds.code !== "1010")
      : account?.type === "revenue" || (movement === "expiry" && account?.type === "liability");
    if (!accountId || !valid || accountId === record.liabilityAccountId) throw new PaymentError("Choose the approved account for this change.");
    if (gift && wallet !== undefined) {
      const face = parseLedgerAmount(gift.remainingBalance)!.minorUnits;
      const available = parseLedgerAmount(wallet)!.minorUnits;
      if (gift.status !== "active" || face <= 0n || face > available) {
        throw new PaymentError("The linked wallet and gift card balances need review.");
      }
      const newBalance = formatMoney(available - face);
      await tx.update(giftCardsTable).set({ remainingBalance: "0.00", status: movement === "expiry" ? "expired" : "refunded" })
        .where(eq(giftCardsTable.id, gift.id));
      await tx.update(clientsTable).set({ walletBalance: newBalance }).where(eq(clientsTable.id, gift.clientId));
      await tx.insert(walletTransactionsTable).values({
        clientId: gift.clientId, type: "debit", amount: formatMoney(face), balanceAfter: newBalance,
        description, referenceType: "gift_card", referenceId: gift.id,
      });
    }
    const [journal] = await tx.insert(journals).values({
      entryDate: date, description, referenceType: "accounting_prepaid_movement", referenceId: id, source: "prepaid", createdBy: actor,
    }).returning();
    await tx.insert(lines).values([
      { journalEntryId: journal.id, accountId: record.liabilityAccountId, debit: value },
      { journalEntryId: journal.id, accountId, credit: value },
    ]);
    const [created] = await tx.insert(movements).values({ requestKey: input.mode === "automatic" ? randomUUID() : input.requestKey, balanceId: id, movement, amount: value, journalEntryId: journal.id }).returning();
    await audit(tx, "post", "accounting_prepaid_movement", created.id, null, created, actor);
    return { status: 201, id: created.id };
  });
}

export async function runSalonPrepaidExpiry(now = new Date()) {
  if (!salonPrepaidEnabled()) throw new Error("Salon prepaid expiry requires accounting test mode.");
  const date = salonDate(now);
  const due = await db.execute<{ id: number }>(sql`
    SELECT prepaid.id
    FROM cas_private.accounting_prepaid_balances prepaid
    JOIN journal_entries receipt ON receipt.id = prepaid.journal_entry_id
    WHERE prepaid.operational_sale_id IS NOT NULL
      AND prepaid.kind IN ('package', 'membership', 'gift_card')
      AND prepaid.expiry_date < ${date} AND receipt.status = 'posted'
      AND prepaid.original_amount > (
        SELECT COALESCE(SUM(change.amount), 0)
        FROM cas_private.accounting_prepaid_movements change
        JOIN journal_entries entry ON entry.id = change.journal_entry_id
        WHERE change.balance_id = prepaid.id AND entry.status = 'posted'
      )
    ORDER BY prepaid.id
  `);
  const posted: number[] = [];
  const deferred: Array<{ id: number; reason: string }> = [];
  for (const { id } of due.rows) {
    try {
      const outcome = await postPrepaidMovement({
        mode: "automatic", id, date, movement: "expiry", reason: "Scheduled salon prepaid expiry",
      });
      if (outcome) posted.push(id);
    } catch (error) {
      if (error instanceof PaymentError || (error instanceof Error && error.message === "ACCOUNTING_PERIOD_CLOSED")) {
        deferred.push({ id, reason: error.message });
      } else {
        throw error;
      }
    }
  }
  return { date, posted, deferred };
}

export async function lockPrepaidBalanceForExtension(tx: AccountingTransaction, id: number, previousExpiryDate: string) {
  const [receipt] = await tx.select({ status: journals.status }).from(balances)
    .innerJoin(journals, eq(journals.id, balances.journalEntryId))
    .where(eq(balances.id, id)).for("update", { of: journals });
  const [balance] = await tx.select().from(balances).where(eq(balances.id, id));
  if (receipt?.status !== "posted" || balance?.expiryDate !== previousExpiryDate) {
    throw new PaymentError("This balance or expiry date changed. Refresh and review it.");
  }
  const [closure] = await tx.select({ id: movements.id }).from(movements)
    .innerJoin(journals, eq(journals.id, movements.journalEntryId))
    .where(and(eq(movements.balanceId, id), sql`${movements.movement} in ('refund', 'expiry')`, eq(journals.status, "posted"))).limit(1);
  if (closure) throw new PaymentError("This prepaid purchase has been closed.");
}
