import type { z } from "zod";
import type { Deadline } from "../deadline.ts";
import { buildMoneiUserAgent } from "../monei/userAgent.ts";
import { CalcomError } from "./errors.ts";
import {
  bookingSchema,
  bookingsPageSchema,
  type CalcomBooking,
  type CalcomConfirmationPolicy,
  type CalcomTokens,
  envelopeSchema,
  eventTypeSchema,
  meSchema,
  tokenErrorSchema,
  tokensSchema,
  webhookSchema,
} from "./schemas.ts";

// Without the right version Cal.com answers with an older schema of the same endpoint.
const BOOKING_VERSION = "2026-02-25";
const BOOKING_LIST_VERSION = "2026-05-01";
const EVENT_TYPE_VERSION = "2026-06-12";

// Cal.com ends the old refresh token when it answers, so a refresh that we cut off costs the merchant
// a new sign-in. Below the 30 s lease of the token lock.
const REFRESH_CALL_MS = 20_000;

/** What our event-type webhook must subscribe to. */
export const WEBHOOK_TRIGGERS = [
  "BOOKING_REQUESTED",
  "BOOKING_RESCHEDULED",
  "BOOKING_CANCELLED",
  "BOOKING_REJECTED",
] as const;

type CalcomRequest = {
  method: "GET" | "POST" | "PATCH" | "DELETE";
  path: string;
  /** The endpoint's `cal-api-version`; the webhook, profile and token endpoints have none. */
  version?: string;
  body?: object;
  maxCallMs?: number;
};
type Reply = { status: number; text: string };

async function send(
  { method, path, version, body, maxCallMs }: CalcomRequest,
  { baseUrl, deadline, accessToken }: { baseUrl: string; deadline: Deadline; accessToken?: string },
): Promise<Reply> {
  try {
    const response = await fetch(`${baseUrl}/v2${path}`, {
      method,
      headers: {
        accept: "application/json",
        "user-agent": buildMoneiUserAgent(),
        ...(accessToken && { authorization: `Bearer ${accessToken}` }),
        ...(version && { "cal-api-version": version }),
        ...(body && { "content-type": "application/json" }),
      },
      body: body && JSON.stringify(body),
      redirect: "error",
      signal: deadline.createSignal(maxCallMs),
    });
    // Read under the same signal: a reply that stalls after its headers is a timeout too.
    return { status: response.status, text: await response.text() };
  } catch {
    // Timeouts and network failures; the cause may carry the request headers, so it is dropped.
    throw new CalcomError({ kind: "retryable" });
  }
}

function isOk({ status }: Reply) {
  return status >= 200 && status < 300;
}

function toCalcomError({ status }: Reply) {
  if (status === 429 || status >= 500) return new CalcomError({ status, kind: "retryable" });
  return new CalcomError({ status, kind: status === 404 ? "notFound" : "refused" });
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** A 2xx body that is not JSON or not `schema` is a Cal.com failure too: the caller retries it. */
function parseData<T extends z.ZodType>(schema: T, data: unknown, status: number): z.output<T> {
  const parsed = schema.safeParse(data);
  if (!parsed.success) throw new CalcomError({ status, kind: "retryable" });
  return parsed.data;
}

function parseReply<T extends z.ZodType>(schema: T, { status, text }: Reply) {
  return parseData(schema, parseJson(text), status);
}

/**
 * `fetch` resolves `.` and `..` and an empty id leaves the path of the whole collection:
 * `DELETE /event-types/{id}/webhooks/` deletes every webhook of the type, the merchant's own too.
 */
function encodeId(id: string) {
  if (/^\.{0,2}$/.test(id)) throw new TypeError("Invalid Cal.com id");
  return encodeURIComponent(id);
}

/**
 * The token endpoint. A refresh returns a new pair and ends the old refresh token, so its caller
 * must store the pair. An `invalid_grant` is the only failure that throws `reconnect`.
 */
export function createCalcomOauth({
  baseUrl,
  clientId,
  clientSecret,
  deadline,
}: {
  baseUrl: string;
  clientId: string;
  clientSecret: string;
  deadline: Deadline;
}) {
  async function requestTokens(grant: Record<string, string>, maxCallMs?: number): Promise<CalcomTokens> {
    const body = { client_id: clientId, client_secret: clientSecret, ...grant };
    const call = { method: "POST", path: "/auth/oauth2/token", body, maxCallMs } as const;
    const reply = await send(call, { baseUrl, deadline });
    if (isOk(reply)) return parseReply(tokensSchema, reply);

    // `notFound` would be about the booking or the event type that the caller reads.
    if (reply.status === 404) throw new CalcomError({ status: 404, kind: "retryable" });
    const error = toCalcomError(reply);
    const isGrantInvalid = tokenErrorSchema.safeParse(parseJson(reply.text)).data?.error === "invalid_grant";
    throw error.kind === "refused" && isGrantInvalid
      ? new CalcomError({ status: reply.status, kind: "reconnect" })
      : error;
  }

  return {
    exchangeCode: ({ code, redirectUri }: { code: string; redirectUri: string }) =>
      requestTokens({ grant_type: "authorization_code", code, redirect_uri: redirectUri }),
    refreshTokens: (refreshToken: string) =>
      requestTokens({ grant_type: "refresh_token", refresh_token: refreshToken }, REFRESH_CALL_MS),
  };
}

/**
 * One client per request or locked run, so its calls share one deadline. On the first 401 it calls
 * `refreshTokens` (which stores the new pair) and goes on with the new access token.
 */
export function createCalcomClient({
  baseUrl,
  tokens,
  deadline,
  refreshTokens,
}: {
  baseUrl: string;
  tokens: Pick<CalcomTokens, "accessToken">;
  deadline: Deadline;
  refreshTokens: () => Promise<Pick<CalcomTokens, "accessToken">>;
}) {
  let current = tokens;
  let refresh: ReturnType<typeof refreshTokens> | undefined;

  async function request(call: CalcomRequest): Promise<Reply> {
    let reply = await send(call, { baseUrl, deadline, accessToken: current.accessToken });
    if (reply.status === 401) {
      // One refresh per client: it lives for seconds and a token for 30 minutes, so a 401 on the
      // new token is a refusal, and calls that fail together share the refresh.
      refresh ??= refreshTokens();
      current = await refresh;
      reply = await send(call, { baseUrl, deadline, accessToken: current.accessToken });
    }
    if (!isOk(reply)) throw toCalcomError(reply);
    return reply;
  }

  async function read<T extends z.ZodType>(schema: T, call: CalcomRequest): Promise<z.output<T>> {
    const reply = await request(call);
    const { data } = parseReply(envelopeSchema, reply);
    return parseData(schema, data, reply.status);
  }

  return {
    getMe: () => read(meSchema, { method: "GET", path: "/me" }),

    /** The personal event types of the signed-in user. */
    listEventTypes: () =>
      read(eventTypeSchema.array(), { method: "GET", path: "/event-types", version: EVENT_TYPE_VERSION }),
    getEventType: (eventTypeId: number) =>
      read(eventTypeSchema, { method: "GET", path: `/event-types/${eventTypeId}`, version: EVENT_TYPE_VERSION }),
    /** Fields left out keep their value. */
    async patchEventType(
      eventTypeId: number,
      patch: { confirmationPolicy?: CalcomConfirmationPolicy; description?: string },
    ) {
      await request({
        method: "PATCH",
        path: `/event-types/${eventTypeId}`,
        version: EVENT_TYPE_VERSION,
        body: patch,
      });
    },

    /** Cal.com signs each delivery with `secret`. */
    async createEventTypeWebhook(eventTypeId: number, webhook: { subscriberUrl: string; secret: string }) {
      await request({
        method: "POST",
        path: `/event-types/${eventTypeId}/webhooks`,
        body: {
          active: true,
          subscriberUrl: webhook.subscriberUrl,
          triggers: WEBHOOK_TRIGGERS,
          secret: webhook.secret,
        },
      });
    },
    // One page holds up to 250 webhooks, the endpoint's default.
    listEventTypeWebhooks: (eventTypeId: number) =>
      read(webhookSchema.array(), { method: "GET", path: `/event-types/${eventTypeId}/webhooks` }),
    async deleteEventTypeWebhook(eventTypeId: number, webhookId: string) {
      await request({ method: "DELETE", path: `/event-types/${eventTypeId}/webhooks/${encodeId(webhookId)}` });
    },

    getBooking: async (uid: string) =>
      read(bookingSchema, { method: "GET", path: `/bookings/${encodeId(uid)}`, version: BOOKING_VERSION }),
    /**
     * The bookings that wait for a confirmation, page by page, so that a caller can work on them before
     * a later page fails. `undefined` stands for one that we could not parse. `afterCreatedAt` is in
     * epoch ms.
     */
    async *listUnconfirmedBookings(filter: {
      eventTypeIds: number[];
      afterCreatedAt: number;
    }): AsyncGenerator<CalcomBooking | undefined> {
      const query = new URLSearchParams({
        status: "unconfirmed",
        eventTypeIds: filter.eventTypeIds.join(","),
        afterCreatedAt: new Date(filter.afterCreatedAt).toISOString(),
        limit: "100",
      });
      for (;;) {
        const reply = await request({ method: "GET", path: `/bookings?${query}`, version: BOOKING_LIST_VERSION });
        const { data, pagination } = parseReply(bookingsPageSchema, reply);
        for (const entry of data) yield bookingSchema.safeParse(entry).data;
        if (!pagination.hasMore) return;
        // Never loop on a cursor that does not move, and never take a cut list for a full one.
        if (!pagination.nextCursor || pagination.nextCursor === query.get("cursor")) {
          throw new CalcomError({ status: reply.status, kind: "retryable" });
        }
        query.set("cursor", pagination.nextCursor);
      }
    },
    // Confirm and decline return the booking, but it can change right after: callers read it again.
    async confirmBooking(uid: string) {
      await request({
        method: "POST",
        path: `/bookings/${encodeId(uid)}/confirm`,
        version: BOOKING_VERSION,
      });
    },
    async declineBooking(uid: string, reason: string) {
      await request({
        method: "POST",
        path: `/bookings/${encodeId(uid)}/decline`,
        version: BOOKING_VERSION,
        body: { reason },
      });
    },
  };
}

export type CalcomClient = ReturnType<typeof createCalcomClient>;
