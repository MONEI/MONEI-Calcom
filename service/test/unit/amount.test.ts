import { expect, it } from "vitest";
import { parseAmount } from "../../ui/amount.ts";

// The booker pays 100 times too much or too little, or one cent less than the price that was typed.
it.each([
  ["50", 5000],
  ["49.50", 4950],
  ["49,5", 4950],
  ["19.99", 1999],
  ["0.07", 7],
  [" 1200 ", 120000],
])("reads '%s' as %i hundredths", (text, amount) => {
  expect(parseAmount(text)).toBe(amount);
});

it.each(["", "1,234", "1.234", "1,234.50", "50 EUR", "-5", ".5", "1e3"])("does not guess what '%s' means", (text) => {
  expect(parseAmount(text)).toBeUndefined();
});
