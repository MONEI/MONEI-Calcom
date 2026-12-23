import { z } from "zod";
import type { createSecrets } from "./crypto/secrets.ts";
import { readSignedValue, signValue } from "./crypto/signedValue.ts";

const cookieName = "__Host-calcom-session";
const maxAgeSeconds = 12 * 60 * 60;

const cookieAttributes = "Path=/; HttpOnly; Secure; SameSite=Strict";

const sessionPayload = z.object({ connectionId: z.string().min(1), exp: z.number() });

/** The value of cookie `name` in a `Cookie` header. */
export function readCookie(header: string | null, name: string) {
  return header
    ?.split(";")
    .map((part) => part.trim())
    .find((part) => part.startsWith(`${name}=`))
    ?.slice(name.length + 1);
}

export function createSessions(secrets: ReturnType<typeof createSecrets>) {
  return {
    /** The `Set-Cookie` value of a 12-hour session; `exp` is epoch ms. */
    async createSessionCookie(connectionId: string): Promise<string> {
      const value = signValue(await secrets.deriveSessionKey(), {
        connectionId,
        exp: Date.now() + maxAgeSeconds * 1000,
      });
      return `${cookieName}=${value}; Max-Age=${maxAgeSeconds}; ${cookieAttributes}`;
    },
    /** Browsers drop a `__Host-` cookie only when the clearing cookie repeats its attributes. */
    buildSignOutCookie(): string {
      return `${cookieName}=; Max-Age=0; ${cookieAttributes}`;
    },
    /** The session's `connectionId` from a `Cookie` header, or `undefined`. Never throws. */
    async readSessionCookie(header: string | null): Promise<string | undefined> {
      const value = readCookie(header, cookieName);
      if (!value) return undefined;

      const parsed = sessionPayload.safeParse(readSignedValue(await secrets.deriveSessionKey(), value));
      if (!parsed.success || parsed.data.exp <= Date.now()) return undefined;
      return parsed.data.connectionId;
    },
  };
}
