import { expect, it } from "vitest";
import { pickPageLanguage } from "../../src/language.ts";

it.each([
  ["de-DE, pt;q=0.8", "pt"],
  ["en;q=0.5, fr", "fr"],
  ["fr;q=0", "es"],
  [null, "es"],
])("Accept-Language %s gives %s", (acceptLanguage, expected) => {
  expect(pickPageLanguage(acceptLanguage)).toBe(expected);
});
