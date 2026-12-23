import { TransactionConflictException } from "@aws-sdk/client-dynamodb";
import { UpdateCommand } from "@aws-sdk/lib-dynamodb";
import nock from "nock";
import { expect, it, vi } from "vitest";
import { Deadline } from "../../src/deadline.ts";
import { calcomApi, readCalcomFixture, useApiServer } from "./apiServer.ts";

const { ctx, table, connections, seedSignIn } = useApiServer();

/** A client that holds the pair stored now, as a request or a sweep row opens it. */
async function openClient(connectionId: string, deadline = new Deadline(20_000)) {
  const connection = await connections.get(connectionId);
  if (!connection) throw new Error("The connection is missing");
  return ctx.openCalcomFor(connection, deadline);
}

/** Cal.com refuses the first access token and accepts the refreshed one. */
function mockExpiredAccess(accepted = "access-2") {
  nock(calcomApi, { reqheaders: { authorization: "Bearer access-1" } }).get("/v2/me").times(2).reply(401);
  const { status, body } = readCalcomFixture("me");
  nock(calcomApi, { reqheaders: { authorization: `Bearer ${accepted}` } }).get("/v2/me").times(2).reply(status, body);
}

/** Answers each refresh of refresh-1 after `beforeReply`, and counts them. */
function mockRefresh(name: string, beforeReply: () => Promise<void> = async () => {}) {
  const { status, body } = readCalcomFixture(name);
  const refresh = { calls: 0 };
  nock(calcomApi)
    .persist()
    .post("/v2/auth/oauth2/token", {
      client_id: "test-client",
      client_secret: "test-client-secret",
      grant_type: "refresh_token",
      refresh_token: "refresh-1",
    })
    .reply(async () => {
      refresh.calls += 1;
      await beforeReply();
      return [status, body];
    });
  return refresh;
}

async function readPair(connectionId: string) {
  const stored = await connections.get(connectionId);
  return {
    accessToken: await ctx.secrets.decrypt(stored?.accessToken ?? ""),
    refreshToken: await ctx.secrets.decrypt(stored?.refreshToken ?? ""),
    tokensVersion: stored?.tokensVersion,
    status: stored?.status,
  };
}

const refreshedPair = { accessToken: "access-2", refreshToken: "refresh-2", tokensVersion: 2, status: "active" };

// Cal.com ends a refresh token on its first use: a second call with it reads as a revoked grant.
it("refreshes once for two concurrent callers, and both go on with the new pair", async () => {
  const { connectionId } = await seedSignIn();
  mockExpiredAccess();
  const refresh = mockRefresh("tokens");
  const clients = [await openClient(connectionId), await openClient(connectionId)];

  const profiles = await Promise.all(clients.map((client) => client.getMe()));

  expect(profiles.map(({ id }) => id)).toEqual([10, 10]);
  expect(refresh.calls).toBe(1);
  expect(await readPair(connectionId)).toEqual(refreshedPair);
});

it("does not refresh again for a caller whose 401 comes after another worker's refresh", async () => {
  const { connectionId } = await seedSignIn();
  mockExpiredAccess();
  const refresh = mockRefresh("tokens");
  const [first, late] = [await openClient(connectionId), await openClient(connectionId)];

  await first.getMe();
  await late.getMe();

  expect(refresh.calls).toBe(1);
  expect(await readPair(connectionId)).toEqual(refreshedPair);
});

it("tells a waiter to retry, not to reconnect, when the holder needs more than 1 s", async () => {
  const { connectionId } = await seedSignIn();
  mockExpiredAccess();
  const started = Promise.withResolvers<void>();
  const answer = Promise.withResolvers<void>();
  const refresh = mockRefresh("tokens", () => {
    started.resolve();
    return answer.promise;
  });
  const [holder, waiter] = [await openClient(connectionId), await openClient(connectionId)];

  const held = holder.getMe();
  await started.promise;
  await expect(waiter.getMe()).rejects.toMatchObject({ name: "CalcomError", kind: "retryable" });
  answer.resolve();
  await held;

  expect(refresh.calls).toBe(1);
  expect(await readPair(connectionId)).toEqual(refreshedPair);
});

it("marks the connection when Cal.com ended the grant, and does not ask again", async () => {
  const { connectionId } = await seedSignIn();
  mockExpiredAccess();
  const refresh = mockRefresh("error-invalid-grant");

  await expect((await openClient(connectionId)).getMe()).rejects.toMatchObject({ kind: "reconnect" });
  expect(await connections.get(connectionId)).toMatchObject({ status: "needs_reconnect", tokensVersion: 1 });

  await expect((await openClient(connectionId)).getMe()).rejects.toMatchObject({ kind: "reconnect" });
  expect(refresh.calls).toBe(1);
});

// The sign-in's pair is the live one; the late answer is about the pair it replaced.
it.each(["tokens", "error-invalid-grant"])(
  "keeps the pair of a sign-in that lands during a refresh answered with %s",
  async (answer) => {
    const { connectionId, calcomUserId } = await seedSignIn();
    mockExpiredAccess("access-3");
    mockRefresh(answer, async () => {
      await connections.signIn({
        calcomUserId,
        calcomEmail: "host@example.com",
        locale: "en",
        accessToken: await ctx.secrets.encrypt("access-3"),
        refreshToken: await ctx.secrets.encrypt("refresh-3"),
        webhookSecret: await ctx.secrets.encrypt("webhook-secret-2"),
      });
    });

    await expect((await openClient(connectionId)).getMe()).resolves.toMatchObject({ id: 10 });

    expect(await readPair(connectionId)).toEqual({
      accessToken: "access-3",
      refreshToken: "refresh-3",
      tokensVersion: 2,
      status: "active",
    });
  },
);

// The old refresh token is already spent, so a pair that is not stored costs the merchant a new sign-in.
it("stores the new pair although another transaction holds the connection at first", async () => {
  const { connectionId } = await seedSignIn();
  mockExpiredAccess();
  mockRefresh("tokens");
  const client = table.getDocumentClient();
  const send = client.send.bind(client) as (command: unknown) => Promise<unknown>;
  let isHeld = true;
  vi.spyOn(client, "send").mockImplementation((async (command: unknown) => {
    if (command instanceof UpdateCommand && isHeld) {
      isHeld = false;
      throw new TransactionConflictException({ message: "Transaction is ongoing for the item", $metadata: {} });
    }
    return send(command);
  }) as typeof client.send);

  await (await openClient(connectionId)).getMe();

  expect(isHeld).toBe(false);
  expect(await readPair(connectionId)).toEqual(refreshedPair);
});

// An answer that our deadline cuts off is a spent refresh token with no new pair.
it("does not start a refresh with too little time left to read the answer", async () => {
  const { connectionId } = await seedSignIn();
  mockExpiredAccess();
  const refresh = mockRefresh("tokens");

  await expect((await openClient(connectionId, new Deadline(8_500))).getMe()).rejects.toMatchObject({
    kind: "retryable",
  });

  expect(refresh.calls).toBe(0);
  expect(await connections.get(connectionId)).toMatchObject({ status: "active", tokensVersion: 1 });
});
