import { parseLedgerAmount } from "./accounting";

type LedgerAccount = {
  code: string;
  name: string;
  isActive: boolean;
};

function formatMinorUnits(value: bigint) {
  const absolute = (value < 0n ? -value : value).toString().padStart(3, "0");
  return `${value < 0n ? "-" : ""}${absolute.slice(0, -2)}.${absolute.slice(-2)}`;
}

function splitCells(line: string) {
  const cells: string[] = [];
  const field = /[ \t]*(?:"((?:[^"]|"")*)"[ \t]*|([^",]*))(,|$)/y;
  for (;;) {
    const match = field.exec(line);
    if (!match) return [];
    cells.push((match[1]?.replace(/""/g, '"') ?? match[2]).trim());
    if (match[3] === "") return cells;
  }
}

export function previewOpeningBalances(csv: string, accounts: LedgerAccount[]) {
  const lines = csv.replace(/^\uFEFF/, "").split(/\r\n|\n|\r/)
    .map((line, index) => ({ line, row: index + 1 }))
    .filter(({ line }) => line.trim());
  const header = lines.shift();
  const columns = header && splitCells(header.line).join(",").toLowerCase();
  const detailed = columns === "account_code,debit,credit,detail";
  if (!detailed && columns !== "account_code,debit,credit") {
    throw new Error("Use account_code,debit,credit with an optional fourth detail column.");
  }
  if (lines.length < 1 || lines.length > 500) {
    throw new Error("Provide between 1 and 500 balance rows.");
  }

  const chart = new Map(accounts.map((account) => [account.code, account]));
  const seen = new Set<string>();
  const rows: Array<{ row: number; code: string; name: string; debit: string; credit: string; detail?: string }> = [];
  const issues: Array<{ row: number; message: string }> = [];
  let debits = 0n;
  let credits = 0n;

  for (const { line, row } of lines) {
    const cells = splitCells(line);
    if (cells.length !== (detailed ? 4 : 3) || !cells[0]) {
      issues.push({ row, message: "Enter one cell for each column in the header." });
      continue;
    }
    const [code, debitCell, creditCell, detail] = cells;
    const controlAccount = code === "1100" || code === "2000";
    const identity = controlAccount && detail ? `${code}:${detail.toLowerCase()}` : code;
    if (detail && detail.length > 160) {
      issues.push({ row, message: "Keep the balance detail to 160 characters." });
      continue;
    }
    const account = chart.get(code);
    if (!account?.isActive) {
      issues.push({ row, message: "Use an existing, active account code." });
      continue;
    }
    if (seen.has(identity)) {
      issues.push({ row, message: "Use one row per account, or a unique invoice or bill reference for each receivable or payable." });
      continue;
    }
    const debit = parseLedgerAmount(debitCell || "0");
    const credit = parseLedgerAmount(creditCell || "0");
    if (!debit || !credit || (debit.minorUnits === 0n) === (credit.minorUnits === 0n)) {
      issues.push({ row, message: "Enter one positive debit or credit, with up to two decimal places." });
      continue;
    }

    seen.add(identity);
    debits += debit.minorUnits;
    credits += credit.minorUnits;
    rows.push({ row, code, name: account.name, debit: debit.decimal, credit: credit.decimal, ...(detail ? { detail } : {}) });
  }

  return {
    rows,
    issues,
    debits: formatMinorUnits(debits),
    credits: formatMinorUnits(credits),
    difference: formatMinorUnits(debits - credits),
    balanced: issues.length === 0 && debits === credits,
  };
}
