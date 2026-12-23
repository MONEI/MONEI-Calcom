import { DeleteCommand, GetCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import nock from "nock";
import { afterEach, describe, expect, it, vi } from "vitest";
import { calcomApi, pickCalcomUserId, readCalcomFixture, useApiServer } from "./apiServer.ts";

const { ctx, table, connections, call, patchConnection, seedConnection, buildCookie } = useApiServer();
const client = table.getDocumentClient();

const code = "calcom-authorization-code";
const redirectUri = "https://app.example.test/api/oauth/calcom/callback";

afterEach(() => {
  vi.useRealTimers();
});

async function start() {
  const response = await call("GET", "/api/oauth/calcom/start", { origin: undefined });
  const authorizeUrl = new URL(response.headers.get("location") ?? "");
  const setCookie = response.headers.getSetCookie()[0] ?? "";
  return {
    status: response.status,
    authorizeUrl,
    state: authorizeUrl.searchParams.get("state") ?? "",
    setCookie,
    cookie: setCookie.split(";")[0] ?? "",
  };
}

function callback(query: Record<string, string>, cookie?: string) {
  return call("GET", `/api/oauth/calcom/callback?${new URLSearchParams(query)}`, { cookie, origin: undefined });
}

function mockTokens(name = "tokens", onBody?: (body: unknown) => void) {
  const { status, body } = readCalcomFixture(name);
  return nock(calcomApi)
    .post("/v2/auth/oauth2/token", (sent) => {
      onBody?.(sent);
      return true;
    })
    .reply(status, body);
}

function buildMe(id: number) {
  const { body } = readCalcomFixture("me");
  return { ...body, data: { ...body.data, id } };
}

/** Cal.com accepts the code and answers as `calcomUserId` with the tokens access-2 and refresh-2. */
function mockSignIn(calcomUserId: number, onBody?: (body: unknown) => void) {
  const tokens = mockTokens("tokens", onBody);
  nock(calcomApi, { reqheaders: { authorization: "Bearer access-2" } })
    .get("/v2/me")
    .reply(200, buildMe(calcomUserId));
  return tokens;
}

async function signIn(calcomUserId: number) {
  mockSignIn(calcomUserId);
  const { state, cookie } = await start();
  return callback({ state, code }, cookie);
}

function readSession(response: Response) {
  const header = response.headers.getSetCookie().find((value) => value.startsWith("__Host-calcom-session="));
  return ctx.sessions.readSessionCookie(header ?? null);
}

async function readItem(PK: string, SK: string) {
  const { Item } = await client.send(
    new GetCommand({ TableName: table.getName(), Key: { PK, SK }, ConsistentRead: true }),
  );
  return Item;
}

function readUser(calcomUserId: number) {
  return readItem(`CALUSER#${calcomUserId}`, "CONN");
}

describe("start", () => {
  it("sends the browser to Cal.com with the final scopes, a state and a cookie that survives the way back", async () => {
    const { status, authorizeUrl, state, setCookie } = await start();

    expect(status).toBe(302);
    expect(authorizeUrl.origin + authorizeUrl.pathname).toBe("https://app.cal.com/auth/oauth2/authorize");
    expect(Object.fromEntries(authorizeUrl.searchParams)).toEqual({
      client_id: "test-client",
      redirect_uri: redirectUri,
      state: expect.stringMatching(/^[\w-]{43}$/),
      scope: "PROFILE_READ EVENT_TYPE_READ EVENT_TYPE_WRITE BOOKING_READ BOOKING_WRITE",
    });
    // Strict would keep the cookie off Cal.com's redirect back.
    expect(setCookie).toMatch(
      new RegExp(
        `^__Host-calcom-connect-calcom-${state}=[\\w-]{43}; Path=/; Max-Age=600; HttpOnly; Secure; SameSite=Lax$`,
      ),
    );
  });
});

describe("callback", () => {
  it("creates a connection with encrypted secrets and signs the merchant in", async () => {
    const calcomUserId = pickCalcomUserId();
    let sent: unknown;
    mockSignIn(calcomUserId, (body) => (sent = body));
    const { state, cookie } = await start();

    const response = await callback({ state, code }, cookie);

    expect(response.status).toBe(200);
    expect(sent).toEqual({
      client_id: "test-client",
      client_secret: "test-client-secret",
      grant_type: "authorization_code",
      code,
      redirect_uri: redirectUri,
    });
    expect(response.headers.getSetCookie()[0]).toBe(
      `__Host-calcom-connect-calcom-${state}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax`,
    );
    const connectionId = await readSession(response);
    const stored = await readItem(`CONN#${connectionId}`, "CONN");
    expect(stored).toMatchObject({
      calcomUserId,
      calcomEmail: "host@example.com",
      locale: "en",
      status: "active",
      tokensVersion: 1,
    });
    expect(JSON.stringify(stored)).not.toMatch(/access-2|refresh-2/);
    expect(await ctx.secrets.decrypt(stored?.accessToken)).toBe("access-2");
    expect(await ctx.secrets.decrypt(stored?.refreshToken)).toBe("refresh-2");
    // 32 random bytes: a short or empty secret lets anyone sign a webhook.
    expect(await ctx.secrets.decrypt(stored?.webhookSecret)).toMatch(/^[\w-]{43}$/);
    expect(await readUser(calcomUserId)).toMatchObject({ connectionId });
  });

  // Login CSRF: a link with an attacker's code must not sign a merchant in to the attacker's connection.
  it.each<[string, number, (attempt: { state: string; cookie: string }) => Promise<Response>]>([
    ["no state", 400, ({ cookie }) => callback({ code }, cookie)],
    [
      "a forged state with its own nonce cookie",
      403,
      () => callback({ state: "f".repeat(43), code }, `__Host-calcom-connect-calcom-${"f".repeat(43)}=${"n".repeat(43)}`),
    ],
    ["no nonce cookie", 403, ({ state }) => callback({ state, code })],
    [
      "the nonce of another sign-in",
      403,
      async ({ state }) => {
        const other = await start();
        const nonce = other.cookie.slice(other.cookie.indexOf("=") + 1);
        return callback({ state, code }, `__Host-calcom-connect-calcom-${state}=${nonce}`);
      },
    ],
    [
      "a state that DynamoDB still has after 10 minutes",
      403,
      ({ state, cookie }) => {
        vi.setSystemTime(Date.now() + 601_000);
        return callback({ state, code }, cookie);
      },
    ],
    [
      "a state that was used before",
      403,
      async ({ state, cookie }) => {
        await callback({ state, error: "access_denied" }, cookie);
        return callback({ state, code }, cookie);
      },
    ],
  ])("refuses %s and stores nothing", async (_case, status, visit) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const calcomUserId = pickCalcomUserId();
    const exchange = mockSignIn(calcomUserId);

    const response = await visit(await start());

    expect(response.status).toBe(status);
    expect(exchange.isDone()).toBe(false);
    expect(await readSession(response)).toBeUndefined();
    expect(await readUser(calcomUserId)).toBeUndefined();
  });

  it("refuses the state of a Connect with MONEI flow and leaves it for that flow", async () => {
    const calcomUserId = pickCalcomUserId();
    const exchange = mockSignIn(calcomUserId);
    const { state, cookie } = await start();
    await client.send(
      new UpdateCommand({
        TableName: table.getName(),
        Key: { PK: `STATE#${state}`, SK: "STATE" },
        UpdateExpression: "SET kind = :monei",
        ExpressionAttributeValues: { ":monei": "monei" },
      }),
    );

    const response = await callback({ state, code }, cookie);

    expect(response.status).toBe(403);
    expect(exchange.isDone()).toBe(false);
    expect(await readUser(calcomUserId)).toBeUndefined();
    expect(await readItem(`STATE#${state}`, "STATE")).toMatchObject({ kind: "monei" });
  });

  // Two connections of one user would sign webhooks with two secrets and split the refunds.
  it("ends two concurrent sign-ins of one user with one connection, and both sessions on it", async () => {
    const calcomUserId = pickCalcomUserId();
    const { status, body } = readCalcomFixture("tokens");
    nock(calcomApi).post("/v2/auth/oauth2/token").times(2).reply(status, body);
    // Holds both profile replies until the second request, so both callbacks save at the same time.
    const arrived: (() => void)[] = [];
    nock(calcomApi)
      .get("/v2/me")
      .times(2)
      .reply(200, async () => {
        await new Promise<void>((resolve) => {
          arrived.push(resolve);
          if (arrived.length === 2) for (const release of arrived) release();
        });
        return buildMe(calcomUserId);
      });
    const attempts = [await start(), await start()];

    const responses = await Promise.all(attempts.map(({ state, cookie }) => callback({ state, code }, cookie)));

    expect(responses.map((response) => response.status)).toEqual([200, 200]);
    const owned = (await connections.list()).filter((connection) => connection.calcomUserId === calcomUserId);
    expect(owned).toHaveLength(1);
    expect(await Promise.all(responses.map(readSession))).toEqual([owned[0]?.connectionId, owned[0]?.connectionId]);
  });

  // The connection still owes declines and refunds, and Cal.com signs its webhooks with the old secret.
  it.each([
    ["that needs a reconnect", { status: "needs_reconnect" }],
    ["that is disconnected", { disconnectedAt: 1_796_860_800_000 }],
  ])("puts a user back on their connection %s", async (_case, fields) => {
    const { connectionId, calcomUserId } = await seedConnection();
    await patchConnection(connectionId, fields);
    const before = await connections.get(connectionId);

    const response = await signIn(calcomUserId);

    expect(response.status).toBe(200);
    expect(await readSession(response)).toBe(connectionId);
    const after = await connections.get(connectionId);
    expect(after).toMatchObject({
      status: "active",
      tokensVersion: 2,
      webhookSecret: before?.webhookSecret,
      moneiKey: before?.moneiKey,
    });
    expect(after?.disconnectedAt).toBeUndefined();
    expect(await ctx.secrets.decrypt(after?.refreshToken ?? "")).toBe("refresh-2");
  });

  it("gives a user whose connection was purged a new one", async () => {
    const { connectionId, calcomUserId } = await seedConnection();
    await client.send(
      new DeleteCommand({ TableName: table.getName(), Key: { PK: `CONN#${connectionId}`, SK: "CONN" } }),
    );

    const response = await signIn(calcomUserId);

    expect(response.status).toBe(200);
    const newId = await readSession(response);
    expect(newId).not.toBe(connectionId);
    expect(await readUser(calcomUserId)).toMatchObject({ connectionId: newId });
    expect(await connections.get(newId ?? "")).toMatchObject({ calcomUserId, tokensVersion: 1 });
  });

  it("changes nothing on a connection that is being purged and asks to try again", async () => {
    const { connectionId, calcomUserId } = await seedConnection();
    await patchConnection(connectionId, { purgingAt: 1_796_860_800_000 });
    const before = await connections.get(connectionId);

    const response = await signIn(calcomUserId);

    expect(response.status).toBe(409);
    expect(await response.text()).toContain("Your earlier connection is being deleted. Try again in a minute.");
    expect(await readSession(response)).toBeUndefined();
    expect(await connections.get(connectionId)).toEqual(before);
  });

  // The purge deletes the partition next, so a sign-in that got through would lose the merchant's data.
  it("changes nothing when the purge starts between the sign-in's read and its write", async () => {
    const { connectionId, calcomUserId } = await seedConnection();
    const send = client.send.bind(client) as (command: unknown) => Promise<unknown>;
    let isPurging = false;
    vi.spyOn(client, "send").mockImplementation((async (command: unknown) => {
      if (command instanceof UpdateCommand && !isPurging) {
        isPurging = true;
        await patchConnection(connectionId, { purgingAt: 1_796_860_800_000 });
      }
      return send(command);
    }) as typeof client.send);

    const response = await signIn(calcomUserId);

    expect(response.status).toBe(409);
    expect(await connections.get(connectionId)).toMatchObject({ tokensVersion: 1, purgingAt: 1_796_860_800_000 });
  });

  // An update of the deleted row would write it back without its webhook secret.
  it("gives a user a new connection when the purge ends between the sign-in's read and its write", async () => {
    const { connectionId, calcomUserId } = await seedConnection();
    const send = client.send.bind(client) as (command: unknown) => Promise<unknown>;
    let isPurged = false;
    vi.spyOn(client, "send").mockImplementation((async (command: unknown) => {
      if (command instanceof UpdateCommand && !isPurged) {
        isPurged = true;
        await send(new DeleteCommand({ TableName: table.getName(), Key: { PK: `CONN#${connectionId}`, SK: "CONN" } }));
      }
      return send(command);
    }) as typeof client.send);

    const response = await signIn(calcomUserId);

    expect(response.status).toBe(200);
    expect(await readItem(`CONN#${connectionId}`, "CONN")).toBeUndefined();
    const newId = await readSession(response);
    expect(await readUser(calcomUserId)).toMatchObject({ connectionId: newId });
    expect(await connections.get(newId ?? "")).toMatchObject({ calcomUserId, tokensVersion: 1 });
  });

  // `invalid_grant` on a sign-in code is about the code: the stored grant still works.
  it.each([
    ["a used code", () => mockTokens("error-invalid-grant"), 400, "The Cal.com sign-in expired or was already used."],
    ["an outage", () => nock(calcomApi).post("/v2/auth/oauth2/token").reply(500), 503, "Cal.com is not available right now."],
    ["a refused client", () => mockTokens("error-invalid-client"), 502, "Cal.com refused the sign-in."],
  ])("shows the try again page on %s and keeps the connection the browser is signed in to", async (_case, mock, status, message) => {
    const { connectionId } = await seedConnection();
    const before = await connections.get(connectionId);
    const write = vi.spyOn(console, "error").mockImplementation(() => undefined);
    mock();
    const { state, cookie } = await start();

    const response = await callback({ state, code }, `${cookie}; ${await buildCookie(connectionId)}`);

    expect(response.status).toBe(status);
    const html = await response.text();
    expect(html).toContain(message);
    expect(html).toContain('href="https://app.example.test/api/oauth/calcom/start"');
    expect(await readSession(response)).toBeUndefined();
    expect(await connections.get(connectionId)).toEqual(before);
    expect(JSON.stringify(write.mock.calls)).not.toMatch(/test-client-secret|calcom-authorization-code/);
  });

  it("explains a denied consent without a code exchange", async () => {
    const exchange = mockTokens();
    const { state, cookie } = await start();

    const response = await callback({ state, error: "access_denied" }, cookie);

    expect(response.status).toBe(400);
    expect(await response.text()).toContain("Cal.com access was denied.");
    expect(exchange.isDone()).toBe(false);
  });
});
