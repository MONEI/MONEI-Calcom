import { type PageLanguage, pickCalcomLanguage } from "../language.ts";

// A term that changes must stay in `priceLinePattern` with its old text: a line that is not found
// again stays on the page beside the new one.
const terms: Record<PageLanguage, string> = {
  es: "recibirás el enlace de pago por correo; paga en un plazo de 2 horas",
  ca: "rebràs l'enllaç de pagament per correu; paga en un termini de 2 hores",
  en: "you get the payment link by email; pay within 2 hours",
  fr: "vous recevrez le lien de paiement par e-mail ; payez sous 2 heures",
  pt: "vai receber o link de pagamento por e-mail; pague no prazo de 2 horas",
};

// With any price and in any of the languages, as both can differ from the ones we would write now. The
// exact terms keep a merchant's own "MONEI · x · y" line theirs.
const priceLinePattern = new RegExp(`MONEI · [^·]+ · (?:${Object.values(terms).join("|")})`);
/** What our line leaves behind when the merchant made it bold or ended it with a full stop. */
const leftoverPattern = /^[\s*_.]*$/;

/** `amount` is in hundredths: every currency the settings take has two decimals. */
function formatAmount(amount: number, currency: string, language: PageLanguage) {
  // Plain `pt` is Brazilian Portuguese, which puts the symbol first.
  const format = new Intl.NumberFormat(language === "pt" ? "pt-PT" : language, { style: "currency", currency });
  // Intl puts no-break spaces around the symbol. An editor can turn them into plain ones, and the
  // line would then read as changed.
  return format.format(amount / 100).replace(/\s/g, " ");
}

/** What a booker reads about the payment on the Cal.com page, in the merchant's language. */
export function buildPriceLine({ amount, currency, locale }: { amount: number; currency: string; locale?: string }) {
  const language = pickCalcomLanguage(locale);
  return `MONEI · ${formatAmount(amount, currency, language)} · ${terms[language]}`;
}

/** Takes the line at `index` out, with one of the empty lines next to it. */
function dropLine(lines: string[], index: number) {
  const isAfterGap = index > 0 && lines[index - 1]?.trim() === "";
  const isBeforeGap = lines[index + 1]?.trim() === "";
  if (isAfterGap) return lines.toSpliced(index - 1, 2);
  return lines.toSpliced(index, isBeforeGap ? 2 : 1);
}

/** The description without our price line; text that the merchant wrote around it stays. */
export function removePriceLine(description: string): string {
  const lines = description.split("\n");
  const index = lines.findIndex((line) => priceLinePattern.test(line));
  if (index === -1) return description;
  const rest = (lines[index] ?? "").replace(priceLinePattern, "");
  const kept = leftoverPattern.test(rest) ? dropLine(lines, index) : lines.with(index, rest.replace(/^\. */, ""));
  return removePriceLine(kept.join("\n"));
}

/** The description with `priceLine` as our only price line, in the place where the merchant has it. */
export function putPriceLine(description: string, priceLine: string) {
  const lines = description.split("\n");
  const index = lines.findIndex((line) => priceLinePattern.test(line));
  if (index === -1) return description.trim() ? `${description}\n\n${priceLine}` : priceLine;
  const after = lines.slice(index + 1);
  return [
    ...lines.slice(0, index),
    // A function: a `$` in the price would be read as a replacement pattern.
    lines[index]?.replace(priceLinePattern, () => priceLine),
    ...(after.length > 0 ? [removePriceLine(after.join("\n"))] : []),
  ].join("\n");
}
