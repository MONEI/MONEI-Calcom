import { createHash } from "node:crypto";
import { UpdateCommand } from "@aws-sdk/lib-dynamodb";
import nock from "nock";
import { afterEach, expect, it, vi } from "vitest";
import { mockAllowed, useApiServer } from "./apiServer.ts";
import { bookingFields } from "./rows.ts";

const { ctx, table, call, connections, patchConnection, seedSignIn, seedConnection, buildCookie } = useApiServer();

const broker = "https://oauth.monei.com";
const redirectUri = "https://app.example.test/api/connect/callback";
const code = "broker-authorization-code";
const liveKey = "mk" + "_live_fixture_5678";
const testKey = "mk" + "_test_fixture_1234";
const unusedLiveKey =
  "MONEI created the &quot;Cal.com&quot; API key mk_live_…5678, and this connection does not use it. Revoke it in MONEI (Settings → API Access).";
const unusedTestKey =
  "MONEI created the &quot;Cal.com&quot; API key mk_test_…1234, and this connection does not use it. Revoke it in MONEI (Settings → API Access).";
const firstLiveKey = "This connection now uses the &quot;Cal.com&quot; API key mk_live_…5678.";
const replacedKey =
  "This connection now uses the &quot;Cal.com&quot; API key mk_test_…1234. Revoke its older &quot;Cal.com&quot; key, if it had one, in MONEI (Settings → API Access).";
const possibleKey = "MONEI can have created a &quot;Cal.com&quot; API key that no connection uses.";

afterEach(() => {
  vi.useRealTimers();
});

function offerKey(apiKey: string, accountId: string) {
  return { apiKey, accountId, signingSecret: "mk" + "sec_fixture" };
}

async function start(connectionId: string, mode: "live" | "test") {
  const response = await call("POST", "/api/connect/start", {
    cookie: await buildCookie(connectionId),
    body: { mode },
  });
  expect(response.status).toBe(200);
  const { url } = (await response.json()) as { url: string };
  const brokerUrl = new URL(url);
  const cookie = response.headers.getSetCookie()[0]?.split(";")[0] ?? "";
  return { brokerUrl, state: brokerUrl.searchParams.get("state") ?? "", cookie };
}

/** The broker's redirect: a navigation from another site, so it never carries the session cookie. */
function callback(state: string, cookie?: string, query: Record<string, string> = { code }) {
  return call("GET", `/api/connect/callback?${new URLSearchParams({ state, ...query })}`, {
    cookie,
    origin: undefined,
  });
}

function mockExchange(offer: object, onForm?: (form: Record<string, string>) => void) {
  return nock(broker)
    .post("/integrations/token", (body) => {
      onForm?.(Object.fromEntries(new URLSearchParams(body)));
      return true;
    })
    .reply(200, offer);
}

async function readStoredKey(connectionId: string) {
  const { moneiKey, moneiAccountId, mode } = (await connections.get(connectionId)) ?? {};
  return { moneiKey: moneiKey && (await ctx.secrets.decrypt(moneiKey)), moneiAccountId, mode };
}

it("stores the chosen mode's key on the connection that started Connect, and on no other", async () => {
  const { connectionId } = await seedSignIn();
  const other = await seedConnection();
  const otherBefore = await connections.get(other.connectionId);
  const { brokerUrl, state, cookie } = await start(connectionId, "live");
  expect(brokerUrl.origin + brokerUrl.pathname).toBe("https://oauth.monei.com/integrations/authorize");
  expect(brokerUrl.searchParams.get("client_id")).toBe("calcom");
  expect(brokerUrl.searchParams.get("redirect_uri")).toBe(redirectUri);
  // Else MONEI makes a key for each mode, and nothing uses the other one.
  expect(brokerUrl.searchParams.get("mode")).toBe("live");
  let form: Record<string, string> = {};
  mockExchange({ live: offerKey(liveKey, "acct-live"), test: offerKey(testKey, "acct-test") }, (sent) => (form = sent));
  mockAllowed("acct-live", true);

  // The browser is signed in to another connection by now: the state decides, not the session.
  const response = await callback(state, `${cookie}; ${await buildCookie(other.connectionId)}`);

  expect(response.status).toBe(200);
  expect(form).toMatchObject({ client_id: "calcom", redirect_uri: redirectUri, code });
  expect(createHash("sha256").update(form.code_verifier ?? "").digest("base64url")).toBe(
    brokerUrl.searchParams.get("code_challenge"),
  );
  expect(await readStoredKey(connectionId)).toEqual({
    moneiKey: liveKey,
    moneiAccountId: "acct-live",
    mode: "live",
  });
  expect(await connections.get(other.connectionId)).toEqual(otherBefore);
  const html = await response.text();
  expect(html).toContain("Connected in live mode.");
  expect(html).toContain(firstLiveKey);
  expect(html).not.toContain("Revoke its older");
  expect(html).toContain(unusedTestKey);
  expect(html).not.toContain(unusedLiveKey);
  expect(response.headers.getSetCookie()).toEqual([
    `__Host-calcom-connect-monei-${state}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax`,
  ]);
});

// Else the replaced key stays active in MONEI, and nobody tells the merchant.
it("asks to revoke the older key when Connect replaced one", async () => {
  const { connectionId } = await seedConnection();
  const { state, cookie } = await start(connectionId, "test");
  mockExchange({ test: offerKey(testKey, "acct-replace") });
  mockAllowed("acct-replace");

  const response = await callback(state, cookie);

  expect(response.status).toBe(200);
  expect(await response.text()).toContain(replacedKey);
});

// A read before the save shows no key, and the key of the other Connect would stay active.
it("asks to revoke the key that another Connect stored right before the save", async () => {
  const { connectionId } = await seedSignIn();
  const { state, cookie } = await start(connectionId, "test");
  mockExchange({ test: offerKey(testKey, "acct-race") });
  mockAllowed("acct-race");
  const racedKey = await ctx.secrets.encrypt("mk_test_raced_key");
  const client = table.getDocumentClient();
  const send = client.send.bind(client) as (command: unknown) => Promise<unknown>;
  let isRaced = false;
  vi.spyOn(client, "send").mockImplementation((async (command: unknown) => {
    if (command instanceof UpdateCommand && !isRaced) {
      isRaced = true;
      await patchConnection(connectionId, { moneiKey: racedKey, moneiAccountId: "acct-race", mode: "test" });
    }
    return send(command);
  }) as typeof client.send);

  const response = await callback(state, cookie);

  expect(response.status).toBe(200);
  expect(await response.text()).toContain(replacedKey);
});

// A form on another site would put the merchant's browser into a Connect flow.
it("refuses a start from another site and gives it no nonce cookie", async () => {
  const { connectionId } = await seedSignIn();

  const response = await call("POST", "/api/connect/start", {
    origin: "https://evil.test",
    cookie: await buildCookie(connectionId),
    body: { mode: "live" },
  });

  expect(response.status).toBe(403);
  expect(response.headers.getSetCookie()).toEqual([]);
});

// The code is worth a key: a link opened in another browser would attach the wrong merchant's account.
it.each<[string, (attempt: { state: string; cookie: string }, connectionId: string) => Promise<Response>]>([
  ["without the nonce cookie", ({ state }) => callback(state)],
  [
    "with the nonce of another attempt",
    async ({ state }, connectionId) => {
      const other = await start(connectionId, "test");
      const nonce = other.cookie.slice(other.cookie.indexOf("=") + 1);
      return callback(state, `__Host-calcom-connect-monei-${state}=${nonce}`);
    },
  ],
])("refuses a callback %s and exchanges nothing", async (_case, visit) => {
  const { connectionId } = await seedSignIn();
  const attempt = await start(connectionId, "test");
  const exchange = mockExchange({ test: offerKey(testKey, "acct-nonce") });

  const response = await visit(attempt, connectionId);

  expect(response.status).toBe(403);
  expect(exchange.isDone()).toBe(false);
  expect(await readStoredKey(connectionId)).toEqual({});
});

it("exchanges the code only once when two callbacks arrive at the same time", async () => {
  const { connectionId } = await seedSignIn();
  const { state, cookie } = await start(connectionId, "test");
  let exchanges = 0;
  nock(broker)
    .persist()
    .post("/integrations/token")
    .reply(200, () => {
      exchanges += 1;
      return { test: offerKey(testKey, "acct-twice") };
    });
  mockAllowed("acct-twice");

  const responses = await Promise.all([callback(state, cookie), callback(state, cookie)]);

  expect(responses.map(({ status }) => status).sort()).toEqual([200, 403]);
  expect(exchanges).toBe(1);
  expect(await readStoredKey(connectionId)).toMatchObject({ moneiKey: testKey });
});

// The broker has made the key by then, and 20 unused keys block every Connect of the MONEI account.
it("refuses a key of another account while a booking is open and names the key to revoke", async () => {
  const { connectionId, moneiAccountId } = await seedConnection();
  await ctx.bookings.create(connectionId, "bkOpen", bookingFields);
  const { state, cookie } = await start(connectionId, "test");
  mockExchange({ test: offerKey(testKey, "acct-other") });
  mockAllowed("acct-other");

  const response = await callback(state, cookie);

  expect(response.status).toBe(409);
  const html = await response.text();
  expect(html).toContain("This MONEI API key belongs to another MONEI account or mode.");
  expect(html).toContain(unusedTestKey);
  expect(await readStoredKey(connectionId)).toEqual({
    moneiKey: "pk_test_seeded_key",
    moneiAccountId,
    mode: "test",
  });
});

// A test key on a merchant who asked for live would confirm bookings that nobody paid.
it("stores nothing when MONEI refuses the chosen mode, and names the other mode's key", async () => {
  const { connectionId } = await seedSignIn();
  const { state, cookie } = await start(connectionId, "live");
  mockExchange({ test: offerKey(testKey, "acct-test"), errors: { live: "not_approved" } });

  const response = await callback(state, cookie);

  expect(response.status).toBe(502);
  const html = await response.text();
  expect(html).toContain("Live: Live keys are available after MONEI approves your account.");
  expect(html).toContain(unusedTestKey);
  expect(await readStoredKey(connectionId)).toEqual({});
});

// A new Connect fails the same way each time, so the page must say what to do first.
it.each([
  [
    "cap",
    "Live: This MONEI account has too many API keys. Revoke the ones that you do not use in MONEI (Settings → API Access), then start Connect again.",
  ],
  ["blocked", "Live: This MONEI account is blocked. Contact MONEI support."],
])("says why MONEI makes no key for the refusal %s", async (code, message) => {
  const { connectionId } = await seedSignIn();
  const { state, cookie } = await start(connectionId, "live");
  mockExchange({ errors: { live: code } });

  const html = await (await callback(state, cookie)).text();

  expect(html).toContain(message);
});

it("does not show an unknown broker code, and asks to revoke nothing when no key was made", async () => {
  const { connectionId } = await seedSignIn();
  const { state, cookie } = await start(connectionId, "live");
  mockExchange({ errors: { live: "future_refusal", test: "no_test_account" } });

  const html = await (await callback(state, cookie)).text();

  expect(html).toContain("Live: MONEI could not complete the connection. Start Connect again.");
  expect(html).not.toContain("future_refusal");
  expect(html).not.toContain("evoke");
});

it("says that the merchant denied the access, and exchanges nothing", async () => {
  const { connectionId } = await seedSignIn();
  const { state, cookie } = await start(connectionId, "test");
  const exchange = mockExchange({ test: offerKey(testKey, "acct-denied") });

  const response = await callback(state, cookie, { error: "access_denied" });

  expect(response.status).toBe(400);
  expect(await response.text()).toContain("Access was denied. Start Connect again to retry.");
  expect(exchange.isDone()).toBe(false);
});

it.each<[string, () => void, number, string, boolean]>([
  [
    "a used code",
    () => nock(broker).post("/integrations/token").reply(400, { error: "invalid_grant" }),
    502,
    "The MONEI authorization code expired or was already used.",
    false,
  ],
  [
    "a refused account",
    () => nock(broker).post("/integrations/token").reply(403, { error: "access_denied" }),
    502,
    "MONEI could not complete the authorization.",
    false,
  ],
  [
    "an answer that was lost",
    () => nock(broker).post("/integrations/token").replyWithError("socket hang up"),
    502,
    "MONEI could not complete the authorization.",
    true,
  ],
  [
    "no answer in 20 s",
    () => {
      // Fake timers run with the clock, so the table and HTTP calls keep their timers.
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"], shouldAdvanceTime: true });
      nock(broker)
        .post("/integrations/token")
        .reply(200, () => {
          vi.advanceTimersByTime(20_000);
          return { test: offerKey(testKey, "acct-late") };
        });
    },
    504,
    "MONEI did not answer in time.",
    true,
  ],
])("explains %s, and tells of a key that can exist", async (_case, mock, status, message, canKeyExist) => {
  const { connectionId } = await seedSignIn();
  const { state, cookie } = await start(connectionId, "test");
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  mock();

  const response = await callback(state, cookie);

  expect(response.status).toBe(status);
  const html = await response.text();
  expect(html).toContain(message);
  expect(html.includes(possibleKey)).toBe(canKeyExist);
  expect(await readStoredKey(connectionId)).toEqual({});
});

// The write can have worked: a key revoked at once would stop every payment of the connection.
it("asks to revoke the new key only after a new Connect when the save fails", async () => {
  const { connectionId } = await seedSignIn();
  const { state, cookie } = await start(connectionId, "test");
  mockExchange({ test: offerKey(testKey, "acct-save") });
  mockAllowed("acct-save");
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  const client = table.getDocumentClient();
  const send = client.send.bind(client) as (command: unknown) => Promise<unknown>;
  vi.spyOn(client, "send").mockImplementation(((command: unknown) =>
    command instanceof UpdateCommand ? Promise.reject(new Error("Table unavailable")) : send(command)) as typeof client.send);

  const response = await callback(state, cookie);

  expect(response.status).toBe(500);
  const html = await response.text();
  expect(html).toContain("Could not save the MONEI API key. Start Connect again.");
  expect(html).toContain("After you connect, revoke the &quot;Cal.com&quot; API key mk_test_…1234");
  expect(html).not.toContain(unusedTestKey);
});
