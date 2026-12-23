import { createHmac } from "node:crypto";
import { expect, it } from "vitest";
import { verifiesCalcomSignature } from "../../../src/calcom/signature.ts";

const text = '{"triggerEvent":"BOOKING_CANCELLED","payload":{"uid":"bk1","title":"Sesión"}}';
const rawBody = Buffer.from(text, "utf8");
const secret = "webhook-secret";
// openssl dgst -sha256 -hmac webhook-secret
const header = "f4a9afa2777fdcdadeb5603343dcdf1560099f84b59c0990502ff52528355cc1";

it("verifies the HMAC of the raw body", () => {
  expect(verifiesCalcomSignature({ rawBody, header, secret })).toBe(true);
});

// Forged webhooks that cancel or refund bookings.
it("refuses the signature of another secret", () => {
  expect(verifiesCalcomSignature({ rawBody, header, secret: "webhook-secret-2" })).toBe(false);
});

it("refuses a body that was parsed and written again", () => {
  const rewritten = Buffer.from(JSON.stringify(JSON.parse(text), null, 1), "utf8");
  expect(verifiesCalcomSignature({ rawBody: rewritten, header, secret })).toBe(false);
});

it("refuses every header when the secret is empty", () => {
  const emptyKeyed = createHmac("sha256", "").update(rawBody).digest("hex");
  expect(verifiesCalcomSignature({ rawBody, header: emptyKeyed, secret: "" })).toBe(false);
});

it.each([
  ["a missing header", null],
  ["an empty header", ""],
  ["a digest in upper case", header.toUpperCase()],
  ["a sha256= prefix", `sha256=${header}`],
  ["a value one character short", header.slice(0, -1)],
  ["a value one character long", `${header}0`],
  ["a multibyte value of the right string length", `${header.slice(0, -1)}é`],
  ["a wrong last character", `${header.slice(0, -1)}2`],
])("refuses %s without throwing", (_case, value) => {
  expect(verifiesCalcomSignature({ rawBody, header: value, secret })).toBe(false);
});
