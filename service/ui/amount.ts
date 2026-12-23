/**
 * The price that the merchant typed, in hundredths; undefined when it is not clear. "1,234" can be a
 * thousand or one with three decimals, so it is refused, and a price needs no digit grouping.
 */
export function parseAmount(text: string): number | undefined {
  const [, whole, decimals = ""] = /^(\d{1,9})(?:[.,](\d{1,2}))?$/.exec(text.trim()) ?? [];
  if (whole === undefined) return undefined;
  return Number(whole + decimals.padEnd(2, "0"));
}

export function formatAmount(amount: number, currency: string) {
  return new Intl.NumberFormat("en", { style: "currency", currency }).format(amount / 100);
}
