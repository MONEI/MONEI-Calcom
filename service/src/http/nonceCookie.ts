import { createHash, randomBytes } from "node:crypto";
import { CONNECT_STATE_LIFETIME_SECONDS, type ConnectKind } from "../db/connectStates.ts";
import { readCookie } from "../session.ts";

const noncePattern = /^[A-Za-z0-9_-]{43}$/;

// One cookie per flow and state, so a second start in another tab leaves the first working.
function getCookieName(kind: ConnectKind, state: string) {
  return `__Host-calcom-connect-${kind}-${state}`;
}

// Lax: the callback is a navigation from another site. Browsers drop a `__Host-` cookie only when
// the clearing cookie repeats its attributes.
function formatCookie(kind: ConnectKind, state: string, value: string, maxAgeSeconds: number) {
  return `${getCookieName(kind, state)}=${value}; Path=/; Max-Age=${maxAgeSeconds}; HttpOnly; Secure; SameSite=Lax`;
}

function hashNonce(nonce: string) {
  return createHash("sha256").update(nonce).digest("base64url");
}

/** Ties `state` to one browser: the cookie to set there and the hash to store with the state. */
export function createNonce(kind: ConnectKind, state: string) {
  const nonce = randomBytes(32).toString("base64url");
  return { nonceHash: hashNonce(nonce), cookie: formatCookie(kind, state, nonce, CONNECT_STATE_LIFETIME_SECONDS) };
}

/** The hash of the nonce this browser holds for `state`, or undefined. */
export function readNonceHash(cookieHeader: string | null, kind: ConnectKind, state: string) {
  const nonce = readCookie(cookieHeader, getCookieName(kind, state));
  return nonce && noncePattern.test(nonce) ? hashNonce(nonce) : undefined;
}

export function buildNonceClearCookie(kind: ConnectKind, state: string) {
  return formatCookie(kind, state, "", 0);
}
