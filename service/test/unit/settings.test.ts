import { expect, it } from "vitest";
import { readSettings } from "../../ui/settings.ts";

function fillForm(fields: Record<string, string>) {
  const form = new FormData();
  for (const [name, value] of Object.entries({ amount: "49.50", currency: "USD", method: "card", ...fields })) {
    form.set(name, value);
  }
  return form;
}

// Bookings are refunded, or not, against the rule that the merchant chose. A disabled "hours" field is not sent.
it.each<[string, Record<string, string>, number | null]>([
  ["No refund", { refund: "none" }, null],
  ["Refund until 0 hours", { refund: "hours", hours: "0" }, 0],
  ["Refund until 24 hours", { refund: "hours", hours: "24" }, 24],
])("sends '%s' as the merchant's refund rule", (_choice, fields, refundHoursBefore) => {
  expect(readSettings(fillForm(fields))).toEqual({
    settings: { amount: 4950, currency: "USD", paymentMethods: ["card"], refundHoursBefore },
  });
});
