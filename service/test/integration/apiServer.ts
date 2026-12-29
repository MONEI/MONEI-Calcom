import { randomInt, randomUUID } from "node:crypto";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { UpdateCommand } from "@aws-sdk/lib-dynamodb";
import nock from "nock";
import { afterAll, afterEach, beforeAll, vi } from "vitest";
import { attachMoneiKey } from "../../src/connection/moneiKey.ts";
import { Deadline } from "../../src/deadline.ts";
import { createNodeServer } from "../../src/entries/http.ts";
import { createRouter } from "../../src/entries/router.ts";
import { createAppContext } from "../../src/handlers/context.ts";
import { readEnv } from "../../src/env.ts";
import { useLocalTable } from "./localTable.ts";

export const publicBaseUrl = "https://app.example.test";
export const moneiApi = "https://api.monei.com";
export const calcomApi = "https://api.cal.com";

export const testEnv = readEnv({
  STAGE: "local",
  PUBLIC_BASE_URL: publicBaseUrl,
  AWS_REGION: "eu-west-1",
  DYNAMODB_ENDPOINT: process.env.DYNAMODB_ENDPOINT,
  ENCRYPTION_KEY: "a".repeat(43),
  CALCOM_CLIENT_ID: "test-client",
  CALCOM_CLIENT_SECRET: "test-client-secret",
});

export function mockAllowed(accountId: string, livemode = false) {
  return nock(moneiApi)
    .get("/v1/allowed-payment-methods")
    .reply(200, { accountId, livemode, paymentMethods: ["card"] });
}

/** A reply built from the examples of Cal.com's OpenAPI spec and OAuth docs. */
export function readCalcomFixture(name: string): { status: number; body: { data?: object } } {
  return JSON.parse(readFileSync(new URL(`../fixtures/calcom/${name}.spec.json`, import.meta.url), "utf8"));
}

/** Test files share no table, but a random id also keeps the tests of one file apart. */
export function pickCalcomUserId() {
  return randomInt(1, 2 ** 40);
}

export function useApiServer() {
  const table = useLocalTable();
  const ctx = createAppContext(testEnv, table);
  const server = createNodeServer({ env: testEnv, router: createRouter(ctx) });
  const { secrets, connections, sessions } = ctx;
  let origin: string;

  beforeAll(async () => {
    nock.disableNetConnect();
    nock.enableNetConnect(/^(?:127\.0\.0\.1|localhost|dynamodb-local|dynamodb-test):\d+$/);
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("No HTTP test server address");
    origin = `http://127.0.0.1:${address.port}`;
  });
  afterEach(() => {
    nock.cleanAll();
    vi.restoreAllMocks();
  });
  afterAll(async () => {
    nock.cleanAll();
    nock.enableNetConnect();
    if (!server.listening) return;
    const closed = once(server, "close");
    server.close();
    await closed;
  });

  /**
   * Sends the exact Origin unless `origin` says otherwise (`undefined` sends none). `rawBody` is
   * sent byte for byte (a signed webhook body); `body` is sent as JSON.
   */
  function call(
    method: string,
    path: string,
    options: {
      body?: unknown;
      rawBody?: string;
      headers?: Record<string, string>;
      cookie?: string;
      origin?: string | undefined;
    } = { origin: publicBaseUrl },
  ) {
    const headers: Record<string, string> = { "content-type": "application/json", ...options.headers };
    const sentOrigin = "origin" in options ? options.origin : publicBaseUrl;
    if (sentOrigin !== undefined) headers.origin = sentOrigin;
    if (options.cookie) headers.cookie = options.cookie;
    return fetch(`${origin}${path}`, {
      method,
      headers,
      redirect: "manual",
      body: options.rawBody ?? (options.body === undefined ? undefined : JSON.stringify(options.body)),
    });
  }

  /** Sets raw attributes of a row in a connection's partition, also those that no code path sets yet. */
  async function patchRow(connectionId: string, SK: string, fields: Record<string, unknown>) {
    const names = Object.keys(fields);
    await table.getDocumentClient().send(
      new UpdateCommand({
        TableName: table.getName(),
        Key: { PK: `CONN#${connectionId}`, SK },
        UpdateExpression: `SET ${names.map((name) => `#${name} = :${name}`).join(", ")}`,
        ConditionExpression: "attribute_exists(PK)",
        ExpressionAttributeNames: Object.fromEntries(names.map((name) => [`#${name}`, name])),
        ExpressionAttributeValues: Object.fromEntries(names.map((name) => [`:${name}`, fields[name]])),
      }),
    );
  }

  function patchConnection(connectionId: string, fields: Record<string, unknown>) {
    return patchRow(connectionId, "CONN", fields);
  }

  /** Signs a Cal.com user in with the tokens access-1 and refresh-1. A new connection has no MONEI key. */
  async function seedSignIn(calcomUserId = pickCalcomUserId()) {
    const signedIn = await connections.signIn({
      calcomUserId,
      calcomEmail: "host@example.com",
      locale: "en",
      accessToken: await secrets.encrypt("access-1"),
      refreshToken: await secrets.encrypt("refresh-1"),
      webhookSecret: await secrets.encrypt("webhook-secret-1"),
    });
    if (signedIn === "purging") throw new Error("The seeded connection is being purged");
    return { ...signedIn, calcomUserId };
  }

  /** A connection with a test-mode MONEI key. */
  async function seedConnection({ moneiKey = "pk_test_seeded_key" }: { moneiKey?: string } = {}) {
    const moneiAccountId = `acct-${randomUUID()}`;
    const { connectionId, calcomUserId } = await seedSignIn();
    mockAllowed(moneiAccountId);
    const { refusal } = await attachMoneiKey(ctx, { connectionId, moneiKey, mode: "test" }, new Deadline(15_000));
    if (refusal) throw new Error(refusal.error);
    return { connectionId, calcomUserId, moneiAccountId };
  }

  async function buildCookie(connectionId: string) {
    return (await sessions.createSessionCookie(connectionId)).split(";")[0];
  }

  return { ctx, table, connections, call, patchRow, patchConnection, seedSignIn, seedConnection, buildCookie };
}
