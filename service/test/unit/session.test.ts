import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createSecrets } from "../../src/crypto/secrets.ts";
import { readEnv } from "../../src/env.ts";
import { createSessions } from "../../src/session.ts";

const { createSessionCookie, readSessionCookie, buildSignOutCookie } = createSessions(
  createSecrets(
    readEnv({
      STAGE: "local",
      PUBLIC_BASE_URL: "https://app.example.test",
      AWS_REGION: "eu-west-1",
      ENCRYPTION_KEY: "a".repeat(43),
      CALCOM_CLIENT_ID: "test-client",
      CALCOM_CLIENT_SECRET: "test-client-secret",
    }),
  ),
);

const connectionId = "0b8f3c1e-5a2d-4e6f-9a7b-1c2d3e4f5a6b";

function toCookieHeader(setCookie: string) {
  return `theme=dark; ${setCookie.split(";")[0]}`;
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-10T12:00:00Z") });
});

afterEach(() => {
  vi.useRealTimers();
});

it("reads back the connection of a cookie it set", async () => {
  const setCookie = await createSessionCookie(connectionId);

  expect(await readSessionCookie(toCookieHeader(setCookie))).toBe(connectionId);
});

it("sets a cookie that scripts cannot read and other sites cannot send, for 12 hours", async () => {
  const attributes = (await createSessionCookie(connectionId)).split("; ").slice(1);

  expect(attributes).toEqual(
    expect.arrayContaining(["HttpOnly", "Secure", "SameSite=Strict", "Max-Age=43200", "Path=/"]),
  );
});

it("accepts a cookie for 12 hours and refuses it after", async () => {
  const header = toCookieHeader(await createSessionCookie(connectionId));
  vi.setSystemTime(new Date("2026-12-10T23:59:59Z"));
  expect(await readSessionCookie(header)).toBe(connectionId);

  vi.setSystemTime(new Date("2026-12-11T00:00:00Z"));
  expect(await readSessionCookie(header)).toBeUndefined();
});

it("refuses a changed cookie", async () => {
  const [name, value] = (await createSessionCookie(connectionId)).split(";")[0].split("=");
  const [body, mac] = value.split(".");
  const bytes = Buffer.from(body, "base64url");
  bytes[bytes.length - 3] ^= 1;

  expect(
    await readSessionCookie(`${name}=${bytes.toString("base64url")}.${mac}`),
  ).toBeUndefined();
});

// A browser keeps a `__Host-` cookie unless the clearing cookie has the same name, Path=/ and Secure.
it("signs out with an expired cookie of the same name and attributes", () => {
  expect(buildSignOutCookie()).toBe(
    "__Host-calcom-session=; Max-Age=0; Path=/; HttpOnly; Secure; SameSite=Strict",
  );
});
