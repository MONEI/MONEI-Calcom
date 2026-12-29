import { PutCommand, QueryCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import nock from "nock";
import { expect, it, vi } from "vitest";
import { attachMoneiKey } from "../../src/connection/moneiKey.ts";
import { Deadline } from "../../src/deadline.ts";
import { mockAllowed, moneiApi, useApiServer } from "./apiServer.ts";
import { bookingFields, seedPayment } from "./rows.ts";

const { ctx, table, connections, call, patchRow, patchConnection, seedSignIn, seedConnection, buildCookie } =
  useApiServer();
const { bookings, payments } = ctx;
const client = table.getDocumentClient();

async function putKey(connectionId: string, moneiKey: string) {
  return call("PUT", "/api/connection/key", { cookie: await buildCookie(connectionId), body: { moneiKey } });
}

async function readStoredKey(connectionId: string) {
  const { moneiKey, moneiAccountId, mode } = (await connections.get(connectionId)) ?? {};
  return { moneiKey: moneiKey && (await ctx.secrets.decrypt(moneiKey)), moneiAccountId, mode };
}

/** A confirmed booking that the sweep still reads: it has a `check` time. */
async function seedConfirmed(connectionId: string) {
  await bookings.create(connectionId, "bkConfirmed", bookingFields);
  await dropDue(connectionId, "BK#bkConfirmed");
  await patchRow(connectionId, "BK#bkConfirmed", {
    state: "confirmed",
    checkPK: `CHECK#${connectionId}`,
    checkSK: "0001803895200000#BK#bkConfirmed",
  });
}

async function dropDue(connectionId: string, SK: string) {
  await client.send(
    new UpdateCommand({
      TableName: table.getName(),
      Key: { PK: `CONN#${connectionId}`, SK },
      UpdateExpression: "REMOVE duePK, dueSK",
    }),
  );
}

async function seedRefunding(connectionId: string) {
  await seedPayment(ctx, connectionId, "pay-refunding");
  await payments.markDue(connectionId, "pay-refunding");
  await patchRow(connectionId, "PAY#pay-refunding", { refund: "refunding" });
}

/** An enabled event type has a `check` time for its drift check, and that is not open work. */
async function seedEventType(connectionId: string, status: "ok" | "restoring") {
  const time = "0001803895200000#ET#101";
  await client.send(
    new PutCommand({
      TableName: table.getName(),
      Item: {
        PK: `CONN#${connectionId}`,
        SK: "ET#101",
        status,
        ...(status === "ok"
          ? { checkPK: `CHECK#${connectionId}`, checkSK: time }
          : { duePK: `DUE#${connectionId}`, dueSK: time }),
      },
    }),
  );
}

it("stores the first key of a connection encrypted, with its account and mode", async () => {
  const { connectionId } = await seedSignIn();
  mockAllowed("acct-first", true);

  const response = await putKey(connectionId, " pk_live_first_key ");

  expect(response.status).toBe(204);
  expect((await connections.get(connectionId))?.moneiKey).not.toContain("pk_live_first_key");
  expect(await readStoredKey(connectionId)).toEqual({
    moneiKey: "pk_live_first_key",
    moneiAccountId: "acct-first",
    mode: "live",
  });
});

// Connect with MONEI gives a scoped key: its prefix is not the one of an account key.
it("stores the scoped key of Connect with MONEI", async () => {
  const { connectionId } = await seedSignIn();
  mockAllowed("acct-scoped");

  const { refusal } = await attachMoneiKey(
    ctx,
    { connectionId, moneiKey: "mk_test_scoped_key", mode: "test" },
    new Deadline(15_000),
  );

  expect(refusal).toBeUndefined();
  expect(await readStoredKey(connectionId)).toEqual({
    moneiKey: "mk_test_scoped_key",
    moneiAccountId: "acct-scoped",
    mode: "test",
  });
});

it("refuses a pasted text that is not an account key without asking MONEI", async () => {
  const { connectionId } = await seedSignIn();
  const allowed = mockAllowed("acct-pasted");

  const response = await putKey(connectionId, "mk_test_pasted_key");

  expect(response.status).toBe(400);
  expect(await response.json()).toEqual({ error: "Use a MONEI API key that starts with pk_test_ or pk_live_." });
  expect(allowed.isDone()).toBe(false);
  expect(await readStoredKey(connectionId)).toEqual({});
});

// A live connection with a test key would confirm bookings that nobody paid.
it("refuses a key whose MONEI mode is not the expected one", async () => {
  const { connectionId } = await seedSignIn();
  mockAllowed("acct-mode", false);

  const response = await putKey(connectionId, "pk_live_but_test_account");

  expect(response.status).toBe(400);
  expect(await readStoredKey(connectionId)).toEqual({});
});

// A key of another account cannot read or refund the payments of the first one.
it.each<[string, (connectionId: string) => Promise<void>]>([
  ["a confirmed booking is still checked", seedConfirmed],
  ["only a refund is open", seedRefunding],
  ["an event type is being restored", (connectionId) => seedEventType(connectionId, "restoring")],
])("refuses a key of another account while %s, and takes a new key of the same account", async (_case, seed) => {
  const { connectionId, moneiAccountId } = await seedConnection();
  await seed(connectionId);
  mockAllowed("acct-other");

  const refused = await putKey(connectionId, "pk_test_other_account");

  expect(refused.status).toBe(409);
  expect(await readStoredKey(connectionId)).toEqual({
    moneiKey: "pk_test_seeded_key",
    moneiAccountId,
    mode: "test",
  });

  mockAllowed(moneiAccountId);
  const accepted = await putKey(connectionId, "pk_test_same_account");

  expect(accepted.status).toBe(204);
  expect(await readStoredKey(connectionId)).toEqual({
    moneiKey: "pk_test_same_account",
    moneiAccountId,
    mode: "test",
  });
});

// A confirmed booking past its `start` has no index key: old bookings must not lock the key for good.
it("takes a key of another account when only past bookings and enabled event types are left", async () => {
  const { connectionId } = await seedConnection();
  await bookings.create(connectionId, "bkPast", bookingFields);
  await dropDue(connectionId, "BK#bkPast");
  await patchRow(connectionId, "BK#bkPast", { state: "confirmed" });
  await seedEventType(connectionId, "ok");
  mockAllowed("acct-other");

  const response = await putKey(connectionId, "pk_test_other_account");

  expect(response.status).toBe(204);
  expect(await readStoredKey(connectionId)).toMatchObject({ moneiAccountId: "acct-other" });
});

// With the first key stored in place of a refused one, the connection looks ready and no payment works.
it.each([
  ["a refused key", 401, 400, "MONEI refused the API key."],
  ["a MONEI outage", 500, 502, "MONEI is not available right now. Try again later."],
])("stores nothing on %s", async (_case, moneiStatus, status, error) => {
  const { connectionId } = await seedSignIn();
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  nock(moneiApi).get("/v1/allowed-payment-methods").reply(moneiStatus, { message: "No" });

  const response = await putKey(connectionId, "pk_test_bad_key");

  expect(response.status).toBe(status);
  expect(await response.json()).toEqual({ error });
  expect(await readStoredKey(connectionId)).toEqual({});
});

// Else the new booking's payment is read with the other account's key, and the booking is declined.
it("refuses the key when a booking is created between the open-rows check and the write", async () => {
  const { connectionId, moneiAccountId } = await seedConnection();
  mockAllowed("acct-other");
  const send = client.send.bind(client) as (command: unknown) => Promise<unknown>;
  let raced: string | undefined;
  vi.spyOn(client, "send").mockImplementation((async (command: unknown) => {
    if (command instanceof UpdateCommand && raced === undefined) {
      raced = await bookings.create(connectionId, "bkRace", bookingFields);
    }
    return send(command);
  }) as typeof client.send);

  const response = await putKey(connectionId, "pk_test_other_account");

  expect(raced).toBe("written");
  expect(response.status).toBe(409);
  expect(await readStoredKey(connectionId)).toMatchObject({ moneiKey: "pk_test_seeded_key", moneiAccountId });
});

// DynamoDB Local has no index lag, so a read that may lag on AWS finds nothing here.
it("counts a booking that the indexes and eventually consistent reads do not show yet", async () => {
  const { connectionId, moneiAccountId } = await seedConnection();
  await seedConfirmed(connectionId);
  mockAllowed("acct-other");
  const send = client.send.bind(client) as (command: unknown) => Promise<unknown>;
  vi.spyOn(client, "send").mockImplementation((async (command: unknown) => {
    if (command instanceof QueryCommand && (command.input.IndexName || !command.input.ConsistentRead)) {
      return { Items: [], Count: 0 };
    }
    return send(command);
  }) as typeof client.send);

  const response = await putKey(connectionId, "pk_test_other_account");

  expect(response.status).toBe(409);
  expect(await readStoredKey(connectionId)).toMatchObject({ moneiAccountId });
});

// DynamoDB cuts a page before it filters: a merchant with many closed rows has open work on a later one.
it("finds an open refund behind a page of closed payments", async () => {
  const { connectionId, moneiAccountId } = await seedConnection();
  await seedPayment(ctx, connectionId, "pay-closed");
  await seedRefunding(connectionId);
  mockAllowed("acct-other");
  const send = client.send.bind(client) as (command: unknown) => Promise<unknown>;
  vi.spyOn(client, "send").mockImplementation((async (command: unknown) => {
    if (command instanceof QueryCommand) command.input.Limit = 1;
    return send(command);
  }) as typeof client.send);

  const response = await putKey(connectionId, "pk_test_other_account");

  expect(response.status).toBe(409);
  expect(await readStoredKey(connectionId)).toMatchObject({ moneiAccountId });
});

// Connect with MONEI can end after the merchant disconnected in another tab.
it("does not store a key on a disconnected connection", async () => {
  const { connectionId } = await seedSignIn();
  await patchConnection(connectionId, { disconnectedAt: 1_796_860_800_000 });
  mockAllowed("acct-late");

  const { refusal } = await attachMoneiKey(
    ctx,
    { connectionId, moneiKey: "mk_test_late_key", mode: "test" },
    new Deadline(15_000),
  );

  expect(refusal).toEqual({
    status: 409,
    error: "This connection was disconnected. Sign in with Cal.com again.",
  });
  expect(await readStoredKey(connectionId)).toEqual({});
});
