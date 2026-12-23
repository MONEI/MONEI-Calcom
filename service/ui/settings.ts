import { parseAmount } from "./amount.ts";
import type { EventTypeSettings } from "./api.ts";

export type SettingsProblem = { field: "amount" | "methods"; text: string };

/** The settings that the merchant entered, or what they must correct first. */
export function readSettings(form: FormData): { settings: EventTypeSettings } | { problem: SettingsProblem } {
  const amount = parseAmount(String(form.get("amount")));
  if (amount === undefined || amount === 0) {
    return { problem: { field: "amount", text: "Enter a price above 0, such as 50 or 49.50." } };
  }
  const paymentMethods = form.getAll("method").map(String);
  if (paymentMethods.length === 0) {
    return { problem: { field: "methods", text: "Choose at least one payment method." } };
  }
  return {
    settings: {
      amount,
      currency: String(form.get("currency")),
      paymentMethods,
      refundHoursBefore: form.get("refund") === "none" ? null : Number(form.get("hours")),
    },
  };
}
