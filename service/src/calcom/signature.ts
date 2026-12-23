import { createHmac, timingSafeEqual } from "node:crypto";

/**
 * `X-Cal-Signature-256` is the lowercase hex HMAC-SHA256 of the raw body, with no prefix. Never throws.
 */
export function verifiesCalcomSignature({
  rawBody,
  header,
  secret,
}: {
  rawBody: Uint8Array;
  header: string | null;
  secret: string;
}): boolean {
  if (!secret || !header) return false;
  // Compare the hex text as bytes: hex decoding would drop invalid characters silently.
  const given = Buffer.from(header, "utf8");
  const expected = Buffer.from(createHmac("sha256", secret).update(rawBody).digest("hex"), "utf8");
  return given.length === expected.length && timingSafeEqual(given, expected);
}
