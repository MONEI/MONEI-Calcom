import { createHmac, timingSafeEqual } from "node:crypto";

const signedValue = /^([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]{43})$/;

function computeMac(key: Buffer, data: string) {
  return createHmac("sha256", key).update(data).digest();
}

/** `<base64url JSON>.<base64url HMAC-SHA256 of the first part>`. */
export function signValue(key: Buffer, payload: object): string {
  const body = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  return `${body}.${computeMac(key, body).toString("base64url")}`;
}

/** The parsed payload, or `undefined` for any malformed or wrongly signed value. Never throws. */
export function readSignedValue(key: Buffer, value: string): unknown {
  const match = signedValue.exec(value);
  if (!match) return undefined;

  const [, body, macText] = match;
  const given = Buffer.from(macText, "base64url");
  // A 43-character base64url text has spare low bits; refuse every spelling but the canonical one.
  if (given.toString("base64url") !== macText) return undefined;
  if (!timingSafeEqual(given, computeMac(key, body))) return undefined;

  try {
    return JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
  } catch {
    return undefined;
  }
}
