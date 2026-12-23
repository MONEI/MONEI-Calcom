import { createHmac } from "node:crypto";
import { DeleteTableCommand } from "@aws-sdk/client-dynamodb";
import { UpdateCommand } from "@aws-sdk/lib-dynamodb";
import type { APIGatewayProxyEventV2, ScheduledEvent } from "aws-lambda";
import nock from "nock";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { createTable, ensureLocalTable } from "../../src/db/table.ts";
import type * as LambdaEntry from "../../src/entries/lambda.ts";
import { createAppContext } from "../../src/handlers/context.ts";
import { calcomApi, pickCalcomUserId, readCalcomFixture, testEnv } from "./apiServer.ts";

if (!testEnv.DYNAMODB_ENDPOINT) throw new Error("DYNAMODB_ENDPOINT is required for integration tests");
// This file drops calcom-monei-local, the make dev table. Thrown here, before any hook exists: afterAll
// still runs when beforeAll throws.
if (new URL(testEnv.DYNAMODB_ENDPOINT).hostname === "dynamodb-local") {
  throw new Error("Run with DYNAMODB_ENDPOINT=http://dynamodb-test:8000 (make test), not the dev table");
}

// The entry reads process.env and uses the stage's default table name, as in AWS.
const table = createTable(testEnv);
const { connections, secrets } = createAppContext(testEnv, table);
let entry: typeof LambdaEntry;

beforeAll(async () => {
  await ensureLocalTable(table);
  vi.stubEnv("STAGE", testEnv.STAGE);
  vi.stubEnv("PUBLIC_BASE_URL", testEnv.PUBLIC_BASE_URL);
  vi.stubEnv("AWS_REGION", testEnv.AWS_REGION);
  vi.stubEnv("DYNAMODB_ENDPOINT", testEnv.DYNAMODB_ENDPOINT);
  vi.stubEnv("ENCRYPTION_KEY", testEnv.ENCRYPTION_KEY);
  vi.stubEnv("CALCOM_CLIENT_ID", testEnv.CALCOM_CLIENT_ID);
  vi.stubEnv("CALCOM_CLIENT_SECRET", testEnv.CALCOM_CLIENT_SECRET);
  entry = await import("../../src/entries/lambda.ts");
  nock.disableNetConnect();
  nock.enableNetConnect(/^(?:127\.0\.0\.1|localhost|dynamodb-test):\d+$/);
});

afterAll(async () => {
  vi.unstubAllEnvs();
  nock.cleanAll();
  nock.enableNetConnect();
  const client = table.getDocumentClient();
  try {
    await client.send(new DeleteTableCommand({ TableName: table.getName() }));
  } finally {
    client.destroy();
  }
});

afterEach(() => vi.restoreAllMocks());

function buildEvent(
  method: string,
  path: string,
  {
    query = "",
    headers = {},
    cookies,
    body,
  }: { query?: string; headers?: Record<string, string>; cookies?: string[]; body?: string } = {},
): APIGatewayProxyEventV2 {
  return {
    version: "2.0",
    routeKey: "$default",
    rawPath: path,
    rawQueryString: query,
    headers,
    cookies,
    // API Gateway encodes each body that it does not take for text.
    body: body === undefined ? undefined : Buffer.from(body, "utf8").toString("base64"),
    isBase64Encoded: body !== undefined,
    requestContext: {
      accountId: "fixture",
      apiId: "fixture",
      domainName: "app.example.test",
      domainPrefix: "app",
      requestId: "fixture",
      routeKey: "$default",
      stage: "$default",
      time: "10/Dec/2026:00:00:00 +0000",
      timeEpoch: 1796860800000,
      http: { method, path, protocol: "HTTP/1.1", sourceIp: "127.0.0.1", userAgent: "test" },
    },
  };
}

/** A new connection, and a cancel webhook that Cal.com signed for it. */
async function seedWebhook() {
  const connection = await seedConnection();
  const body = JSON.stringify({ triggerEvent: "BOOKING_CANCELLED", payload: { uid: "bkLambda", title: "Sesión ☕" } });
  const signature = createHmac("sha256", "webhook-secret-1").update(Buffer.from(body, "utf8")).digest("hex");
  const { connectionId } = connection;
  const event = buildEvent("POST", `/api/webhooks/calcom/${connectionId}`, {
    headers: { "content-type": "application/json", "x-cal-signature-256": signature },
    body,
  });
  return { connectionId, event };
}

async function seedConnection() {
  const signedIn = await connections.signIn({
    calcomUserId: pickCalcomUserId(),
    calcomEmail: "host@example.com",
    locale: "en",
    accessToken: await secrets.encrypt("access-1"),
    refreshToken: await secrets.encrypt("refresh-1"),
    webhookSecret: await secrets.encrypt("webhook-secret-1"),
  });
  if (signedIn === "purging") throw new Error("The seeded connection is being purged");
  return signedIn;
}

// Every signature in production fails when the bytes change on the way.
it("passes a base64 webhook body to the route byte for byte, so its signature verifies", async () => {
  const { event } = await seedWebhook();
  const read = nock(calcomApi).get("/v2/bookings/bkLambda").reply(404, { status: "error" });

  // The 502 is for the 404 of the booking. A signature that does not verify gets a 401 and reads nothing.
  expect((await entry.handler(event)).statusCode).toBe(502);

  expect(read.isDone()).toBe(true);
});

// A cancel that nobody stored and nobody hears about. The path has the connection, the body the booking.
it("answers 500 and raises the alarm by route pattern when a webhook could not be stored", async () => {
  const { connectionId, event } = await seedWebhook();
  await table.getDocumentClient().send(
    new UpdateCommand({
      TableName: table.getName(),
      Key: { PK: `CONN#${connectionId}`, SK: "CONN" },
      UpdateExpression: "SET purgingAt = :now",
      ExpressionAttributeValues: { ":now": Date.now() },
    }),
  );
  const logs = vi.spyOn(console, "error").mockImplementation(() => undefined);

  expect(await entry.handler(event)).toEqual({ statusCode: 500, body: "Internal server error" });

  expect(logs.mock.calls.map(([line]) => JSON.parse(String(line)) as unknown)).toEqual([
    {
      level: "critical",
      event: "request_failed",
      method: "POST",
      route: "/api/webhooks/calcom/:connectionId",
      error: { name: "Error" },
    },
  ]);
});

// Lambda freezes the run when the promise resolves: the declines, confirms and refunds would stop.
it("does the work of the scheduled sweep before its promise resolves", async () => {
  const { connectionId } = await seedConnection();
  await table.getDocumentClient().send(
    new UpdateCommand({
      TableName: table.getName(),
      Key: { PK: `CONN#${connectionId}`, SK: "CONN" },
      UpdateExpression: "SET disconnectedAt = :old",
      ExpressionAttributeValues: { ":old": Date.now() - 31 * 24 * 60 * 60_000 },
    }),
  );

  await entry.sweep({} as ScheduledEvent);

  expect(await connections.get(connectionId)).toBeUndefined();
});

// API Gateway sends a joined Set-Cookie header as one cookie: the session would be lost, and only here.
it("returns both Set-Cookie values of the Cal.com callback as separate cookies", async () => {
  const start = await entry.handler(buildEvent("GET", "/api/oauth/calcom/start"));
  const state = new URL(String(start.headers?.location)).searchParams.get("state") ?? "";
  const nonce = start.cookies?.[0]?.split(";")[0] ?? "";
  const tokens = readCalcomFixture("tokens");
  const me = readCalcomFixture("me");
  nock(calcomApi).post("/v2/auth/oauth2/token").reply(tokens.status, tokens.body);
  nock(calcomApi).get("/v2/me").reply(me.status, me.body);

  const result = await entry.handler(
    buildEvent("GET", "/api/oauth/calcom/callback", {
      query: new URLSearchParams({ state, code: "calcom-authorization-code" }).toString(),
      cookies: ["theme=dark", nonce],
    }),
  );

  expect(result.statusCode).toBe(200);
  expect(result.headers).not.toHaveProperty("set-cookie");
  expect(result.cookies).toEqual([
    `${nonce.split("=")[0]}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax`,
    expect.stringMatching(/^__Host-calcom-session=[^;,]+; Max-Age=43200; /),
  ]);
});
