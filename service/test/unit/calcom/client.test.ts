import { readFileSync } from "node:fs";
import nock from "nock";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { type CalcomClient, createCalcomClient, createCalcomOauth } from "../../../src/calcom/client.ts";
import { Deadline } from "../../../src/deadline.ts";

const api = "https://api.cal.test";
const uid = "booking_uid_123";
const grant = { client_id: "client-1", client_secret: "secret-1" };
const refreshBody = { ...grant, grant_type: "refresh_token", refresh_token: "refresh-1" };

type Fixture = { status: number; body: { data: Record<string, unknown> } & Record<string, unknown> };

/** Built from the examples of Cal.com's OpenAPI spec and OAuth docs, not from real replies. */
function readFixture(name: string): Fixture {
  return JSON.parse(readFileSync(new URL(`../../fixtures/calcom/${name}.spec.json`, import.meta.url), "utf8"));
}

function reply(interceptor: nock.Interceptor, name: string) {
  const { status, body } = readFixture(name);
  return interceptor.reply(status, body);
}

function replyWithData(interceptor: nock.Interceptor, name: string, changes: object) {
  const { status, body } = readFixture(name);
  return interceptor.reply(status, { ...body, data: { ...body.data, ...changes } });
}

function createOauth(deadline = new Deadline(20_000)) {
  return createCalcomOauth({ baseUrl: api, clientId: "client-1", clientSecret: "secret-1", deadline });
}

function createClient(deadline = new Deadline(20_000)) {
  return createCalcomClient({
    baseUrl: api,
    tokens: { accessToken: "access-1" },
    deadline,
    refreshTokens: () => createOauth(deadline).refreshTokens("refresh-1"),
  });
}

function calcom(accessToken = "access-1") {
  return nock(api, { reqheaders: { authorization: `Bearer ${accessToken}` } });
}

beforeEach(() => nock.disableNetConnect());
afterEach(() => {
  nock.cleanAll();
  nock.enableNetConnect();
  vi.restoreAllMocks();
});

type Call = (client: CalcomClient) => Promise<unknown>;

// Cal.com answers a call with no version, or an old one, with an older schema of the same endpoint.
it.each<[string, Call, string, string, string, nock.RequestBodyMatcher | undefined, string]>([
  ["listEventTypes", (c) => c.listEventTypes(), "2026-06-12", "GET", "/v2/event-types", undefined, "event-types"],
  ["getEventType", (c) => c.getEventType(1), "2026-06-12", "GET", "/v2/event-types/1", undefined, "event-type"],
  [
    "patchEventType",
    (c) => c.patchEventType(1, { confirmationPolicy: { disabled: true }, description: "Flan" }),
    "2026-06-12",
    "PATCH",
    "/v2/event-types/1",
    { confirmationPolicy: { disabled: true }, description: "Flan" },
    "event-type",
  ],
  ["getBooking", (c) => c.getBooking(uid), "2026-02-25", "GET", `/v2/bookings/${uid}`, undefined, "booking"],
  ["confirmBooking", (c) => c.confirmBooking(uid), "2026-02-25", "POST", `/v2/bookings/${uid}/confirm`, "", "booking"],
  [
    "declineBooking",
    (c) => c.declineBooking(uid, "Not paid in time"),
    "2026-02-25",
    "POST",
    `/v2/bookings/${uid}/decline`,
    { reason: "Not paid in time" },
    "booking",
  ],
])("%s sends its version, path and body", async (_name, call, version, method, path, body, fixture) => {
  const mock = reply(calcom().matchHeader("cal-api-version", version).intercept(path, method, body), fixture);

  await call(createClient());

  expect(mock.isDone()).toBe(true);
});

it.each<[string, Call, string, string, nock.RequestBodyMatcher | undefined, string]>([
  ["getMe", (c) => c.getMe(), "GET", "/v2/me", undefined, "me"],
  ["listEventTypeWebhooks", (c) => c.listEventTypeWebhooks(1), "GET", "/v2/event-types/1/webhooks", undefined, "webhooks"],
  [
    "createEventTypeWebhook",
    (c) => c.createEventTypeWebhook(1, { subscriberUrl: "https://calcom.example.test/hook", secret: "s" }),
    "POST",
    "/v2/event-types/1/webhooks",
    {
      active: true,
      subscriberUrl: "https://calcom.example.test/hook",
      triggers: ["BOOKING_REQUESTED", "BOOKING_RESCHEDULED", "BOOKING_CANCELLED", "BOOKING_REJECTED"],
      secret: "s",
    },
    "webhook",
  ],
  // The path without the id deletes the merchant's own webhooks too.
  [
    "deleteEventTypeWebhook",
    (c) => c.deleteEventTypeWebhook(1, "webhook-1"),
    "DELETE",
    "/v2/event-types/1/webhooks/webhook-1",
    undefined,
    "webhook",
  ],
])("%s sends its path and body with no version", async (_name, call, method, path, body, fixture) => {
  const scope = nock(api, { reqheaders: { authorization: "Bearer access-1" }, badheaders: ["cal-api-version"] });
  const mock = reply(scope.intercept(path, method, body), fixture);

  await call(createClient());

  expect(mock.isDone()).toBe(true);
});

// fetch turns `webhooks/` and `webhooks/.` into the delete-all path, and `webhooks/..` into the event type.
it.each(["", ".", ".."])("sends no request to delete the webhook %j", async (webhookId) => {
  const send = vi.spyOn(globalThis, "fetch");

  await expect(createClient().deleteEventTypeWebhook(1, webhookId)).rejects.toThrow("Invalid Cal.com id");

  expect(send).not.toHaveBeenCalled();
});

it("exchanges a code for the token pair", async () => {
  reply(
    nock(api, { badheaders: ["authorization"] }).post("/v2/auth/oauth2/token", {
      ...grant,
      grant_type: "authorization_code",
      code: "code-1",
      redirect_uri: "https://calcom.example.test/callback",
    }),
    "tokens",
  );

  await expect(
    createOauth().exchangeCode({ code: "code-1", redirectUri: "https://calcom.example.test/callback" }),
  ).resolves.toEqual({ accessToken: "access-2", refreshToken: "refresh-2" });
});

it("refreshes once after a 401 and uses the new token from then on", async () => {
  calcom("access-1").get(`/v2/bookings/${uid}`).reply(401);
  const refresh = reply(nock(api).post("/v2/auth/oauth2/token", refreshBody), "tokens");
  reply(calcom("access-2").get(`/v2/bookings/${uid}`), "booking");
  const next = reply(calcom("access-2").get("/v2/me"), "me");
  const client = createClient();

  await expect(client.getBooking(uid)).resolves.toMatchObject({ uid });
  await client.getMe();

  expect(refresh.isDone()).toBe(true);
  expect(next.isDone()).toBe(true);
});

// Cal.com ends a refresh token at its first use: a second refresh reads as a revoked grant.
it("refreshes once for two calls that get a 401 together", async () => {
  calcom("access-1").get("/v2/me").reply(401).get(`/v2/bookings/${uid}`).reply(401);
  reply(nock(api).post("/v2/auth/oauth2/token", refreshBody), "tokens");
  reply(nock(api).post("/v2/auth/oauth2/token", refreshBody), "error-invalid-grant");
  reply(calcom("access-2").get("/v2/me"), "me");
  reply(calcom("access-2").get(`/v2/bookings/${uid}`), "booking");
  const client = createClient();

  await expect(Promise.all([client.getMe(), client.getBooking(uid)])).resolves.toMatchObject([{ id: 10 }, { uid }]);
});

it("gives up when the new token gets a 401 too", async () => {
  let calls = 0;
  let refreshes = 0;
  nock(api)
    .persist()
    .get("/v2/me")
    .reply(401, () => void (calls += 1))
    .post("/v2/auth/oauth2/token")
    .reply(200, () => {
      refreshes += 1;
      return readFixture("tokens").body;
    });

  await expect(createClient().getMe()).rejects.toMatchObject({ name: "CalcomError", status: 401, kind: "refused" });

  expect({ calls, refreshes }).toEqual({ calls: 2, refreshes: 1 });
});

// `reconnect` stops the connection until the merchant signs in again, so only a dead grant may give it.
it.each([
  ["an invalid_grant", "reconnect", 400, readFixture("error-invalid-grant").body],
  ["a wrong client secret", "refused", 401, readFixture("error-invalid-client").body],
  ["an outage", "retryable", 503, "<html><body>Service Unavailable</body></html>"],
])("turns %s of the token endpoint into %s", async (_case, kind, status, body) => {
  calcom().get("/v2/me").reply(401);
  nock(api).post("/v2/auth/oauth2/token").reply(status, body);

  await expect(createClient().getMe()).rejects.toMatchObject({ name: "CalcomError", status, kind });
});

// Each booking would look deleted, and paid ones would be refunded.
it("does not take a 404 of the token endpoint for a missing booking", async () => {
  nock(api).post("/v2/auth/oauth2/token").reply(404);

  await expect(createOauth().refreshTokens("refresh-1")).rejects.toMatchObject({ status: 404, kind: "retryable" });
});

it.each([
  [403, "refused"],
  [404, "notFound"],
  [429, "retryable"],
  [500, "retryable"],
])("classifies a %i as %s", async (status, kind) => {
  nock(api)
    .get(`/v2/bookings/${uid}`)
    .reply(status, { status: "error", error: { code: "ERROR", message: "Fixture" } });

  await expect(createClient().getBooking(uid)).rejects.toMatchObject({ name: "CalcomError", status, kind });
});

it.each([
  ["a body that is not JSON", "<html><body>Maintenance</body></html>"],
  ["a body of another shape", { status: "success", data: { uid } }],
])("turns a 200 with %s into a retryable error", async (_case, body) => {
  nock(api).get(`/v2/bookings/${uid}`).reply(200, body);

  await expect(createClient().getBooking(uid)).rejects.toMatchObject({ name: "CalcomError", kind: "retryable" });
});

// fetch is stubbed here: nock's interceptor breaks undici when a delayed reply is aborted.
it("turns a reply slower than the deadline into a retryable error", async () => {
  vi.spyOn(globalThis, "fetch").mockImplementation((_input, init) => {
    const signal = init?.signal;
    if (!signal) return Promise.reject(new Error("Cal.com call without a deadline"));
    return new Promise((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
  });

  // About 100 ms left after the 1 s response reserve.
  await expect(createClient(new Deadline(1_100)).getBooking(uid)).rejects.toMatchObject({
    name: "CalcomError",
    kind: "retryable",
    status: undefined,
  });
});

// A refresh ends the old refresh token: one that we cut off after the usual 8 s costs a new sign-in.
it("waits 20 s for the answer to a refresh", async () => {
  const timeout = vi.spyOn(AbortSignal, "timeout");
  reply(nock(api).post("/v2/auth/oauth2/token", refreshBody), "tokens");

  await createOauth(new Deadline(25_000)).refreshTokens("refresh-1");

  expect(timeout.mock.calls).toEqual([[20_000]]);
});

it("reads a booking", async () => {
  reply(calcom().get(`/v2/bookings/${uid}`), "booking");

  await expect(createClient().getBooking(uid)).resolves.toEqual({
    uid,
    status: "pending",
    start: 1723563000000,
    createdAt: 1723476600000,
    updatedAt: 1723476660000,
    eventTypeId: 50,
    hostIds: [10],
    booker: { email: "john@example.com", timeZone: "America/New_York", language: "en" },
    rescheduledFromUid: "previous_uid_123",
    rescheduledToUid: undefined,
  });
});

// Cal.com's source gives these values, which its spec does not name. A read that fails on them would
// keep a paid booking unconfirmed.
it("reads a booking with a deleted host and event type, and no update time or language", async () => {
  replyWithData(calcom().get(`/v2/bookings/${uid}`), "booking", {
    hosts: [{ id: "unknown", name: "unknown", email: "unknown" }],
    eventType: null,
    updatedAt: null,
    attendees: [{ name: "John Doe", email: "john@example.com", timeZone: "America/New_York", language: null }],
  });

  await expect(createClient().getBooking(uid)).resolves.toMatchObject({
    hostIds: ["unknown"],
    eventTypeId: undefined,
    updatedAt: undefined,
    booker: { language: undefined },
  });
});

it("lists the bookings of every page", async () => {
  const query = {
    status: "unconfirmed",
    eventTypeIds: "50,51",
    afterCreatedAt: "2024-08-12T00:00:00.000Z",
    limit: "100",
  };
  const page = readFixture("bookings-page").body;
  const scope = calcom().matchHeader("cal-api-version", "2026-05-01");
  scope.get("/v2/bookings").query(query).reply(200, page);
  scope
    .get("/v2/bookings")
    .query({ ...query, cursor: "page-2" })
    .reply(200, {
      ...page,
      data: [{ ...readFixture("booking").body.data, uid: "booking_uid_456" }],
      pagination: { nextCursor: null, hasMore: false },
    });

  const bookings = await Array.fromAsync(
    createClient().listUnconfirmedBookings({ eventTypeIds: [50, 51], afterCreatedAt: Date.UTC(2024, 7, 12) }),
  );

  expect(bookings.map((booking) => booking?.uid)).toEqual(["booking_uid_123", "booking_uid_456"]);
});

// A cut list that reads as complete moves the missed-booking scan past bookings nobody saw.
it.each([
  ["no cursor", null, 1],
  ["the same cursor again", "page-2", 2],
])("fails when a page has more with %s", async (_case, nextCursor, calls) => {
  let requests = 0;
  nock(api)
    .persist()
    .get("/v2/bookings")
    .query(true)
    .reply(200, () => {
      requests += 1;
      return { status: "success", data: [], pagination: { nextCursor, hasMore: true } };
    });

  await expect(
    Array.fromAsync(createClient().listUnconfirmedBookings({ eventTypeIds: [50], afterCreatedAt: 0 })),
  ).rejects.toMatchObject({ name: "CalcomError", kind: "retryable" });
  expect(requests).toBe(calls);
});

it("reads an event type; a missing calendar confirmation means false", async () => {
  reply(calcom().get("/v2/event-types/1"), "event-type");

  await expect(createClient().getEventType(1)).resolves.toEqual({
    id: 1,
    title: "Learn the secrets of masterchief!",
    description: "Discover the culinary wonders of Argentina by making the best flan ever!",
    ownerId: 10,
    hasPaymentApp: false,
    hasSeats: false,
    isRecurring: false,
    requiresEmail: true,
    confirmationPolicy: {
      type: "always",
      blockUnconfirmedBookingsInBooker: true,
      allowHostCalendarConfirmation: false,
    },
  });
});

// Each of these makes a type that must not take MONEI payments; a missed one charges twice or holds slots.
it.each([
  ["seats", { seats: { seatsPerTimeSlot: 4, showAttendeeInfo: true, showAvailabilityCount: true } }, { hasSeats: true }],
  ["a recurrence", { recurrence: { interval: 1, occurrences: 10, frequency: "weekly" } }, { isRecurring: true }],
  ["another payment app", { price: 5000, metadata: { apps: { stripe: { enabled: true, price: 5000 } } } }, { hasPaymentApp: true }],
  ["an optional email", { bookingFields: [{ field: "email", required: false, hidden: false }] }, { requiresEmail: false }],
  ["a hidden email", { bookingFields: [{ field: "email", required: true, hidden: true }] }, { requiresEmail: false }],
])("reads an event type with %s", async (_case, changes, expected) => {
  replyWithData(calcom().get("/v2/event-types/1"), "event-type", changes);

  await expect(createClient().getEventType(1)).resolves.toMatchObject(expected);
});

// The restore sends the original policy back: a lost threshold would ask for confirmation of every booking.
it("keeps the notice threshold of a policy", async () => {
  const confirmationPolicy = {
    type: "time",
    noticeThreshold: { unit: "minutes", count: 30 },
    blockUnconfirmedBookingsInBooker: false,
    allowHostCalendarConfirmation: true,
  };
  replyWithData(calcom().get("/v2/event-types/1"), "event-type", { confirmationPolicy });

  await expect(createClient().getEventType(1)).resolves.toMatchObject({ confirmationPolicy });
});

// The spec types the id as a number, Cal.com's database as a string; the delete path takes a string.
it.each([
  ["webhook-1", "webhook-1"],
  [1, "1"],
])("lists the webhook %j with the id %j and without its secret", async (id, expected) => {
  const { data } = readFixture("webhook").body;
  calcom()
    .get("/v2/event-types/1/webhooks")
    .reply(200, { status: "success", data: [{ ...data, id }] });

  await expect(createClient().listEventTypeWebhooks(1)).resolves.toEqual([
    {
      id: expected,
      subscriberUrl: "https://calcom.example.test/api/webhooks/calcom/c1",
      active: true,
      triggers: ["BOOKING_REQUESTED", "BOOKING_RESCHEDULED", "BOOKING_CANCELLED", "BOOKING_REJECTED"],
    },
  ]);
});
