export const moneyLimit = 10n ** 18n;

export function formatMoney(cents: bigint) {
  return (cents < 0n ? "-" : "") + (cents < 0n ? -cents : cents).toString().padStart(3, "0").replace(/(\d{2})$/, ".$1");
}

export function parseTaxRate(value: string) {
  const match = /^(\d{1,3})(?:\.(\d{1,4}))?$/.exec(value);
  if (!match) return null;
  const units = BigInt(match[1] + (match[2] ?? "").padEnd(4, "0"));
  return units <= 1000000n ? units : null;
}

export function calculateDocumentVat(amounts: bigint[], rate: bigint, inclusive: boolean) {
  let net = 0n;
  let vat = 0n;
  let requiresRounding = false;
  const denominator = 1000000n + (inclusive ? rate : 0n);
  for (const amount of amounts) {
    const numerator = amount * rate;
    const tax = (numerator * 2n + denominator) / (denominator * 2n);
    requiresRounding ||= numerator % denominator !== 0n;
    vat += tax;
    net += inclusive ? amount - tax : amount;
  }
  return { net, vat, total: net + vat, requiresRounding };
}
