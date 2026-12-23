import { readVariable } from "./env.ts";

const apiUrl = "https://api.cal.com/v2";
const bookingVersion = "2026-02-25";
const eventTypeVersion = "2026-06-12";
const slotVersion = "2024-09-04";
/** The time zone of the test account's schedule, 9:00 to 17:00 from Monday to Friday. */
const timeZone = "Europe/Madrid";
const hourMs = 60 * 60 * 1000;
const dayMs = 24 * hourMs;

export type CalcomBooking = {
  uid: string;
  status: "pending" | "accepted" | "rejected" | "cancelled" | "awaiting_host";
  start: string;
  rescheduledFromUid?: string | null;
  rescheduledToUid?: string | null;
  bookingFieldsResponses?: { email?: string };
};

export type CalcomEventType = {
  id: number;
  title: string;
  description: string | null;
  confirmationPolicy: Record<string, unknown> | null;
};

type Call = { version?: string; body?: unknown; isSignedOut?: boolean };

/** Errors carry no key and no response body. */
async function callCalcom<T>(method: string, path: string, { version, body, isSignedOut = false }: Call = {}): Promise<T> {
  const response = await fetch(`${apiUrl}${path}`, {
    method,
    headers: {
      accept: "application/json",
      "user-agent": "MONEI/Calcom/e2e",
      ...(isSignedOut ? {} : { authorization: `Bearer ${readVariable("CALCOM_E2E_API_KEY")}` }),
      ...(version && { "cal-api-version": version }),
      ...(body !== undefined && { "content-type": "application/json" }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) throw new Error(`Cal.com answered ${response.status} to ${method} ${path}`);
  return ((await response.json()) as { data: T }).data;
}

export function createEventType(title: string) {
  const slug = title.toLowerCase().replace(/[^a-z0-9]+/g, "-");
  return callCalcom<CalcomEventType>("POST", "/event-types", {
    version: eventTypeVersion,
    body: { title, slug, lengthInMinutes: 30 },
  });
}

export function readEventType(id: number) {
  return callCalcom<CalcomEventType>("GET", `/event-types/${id}`, { version: eventTypeVersion });
}

/** Changes an event type as the merchant does in Cal.com. */
export async function changeEventType(
  id: number,
  change: { description?: string; seats?: Record<string, unknown>; confirmationPolicy?: Record<string, unknown> },
) {
  await callCalcom("PATCH", `/event-types/${id}`, { version: eventTypeVersion, body: change });
}

export async function deleteEventType(id: number) {
  await callCalcom("DELETE", `/event-types/${id}`, { version: eventTypeVersion });
}

export async function countWebhooks(eventTypeId: number) {
  return (await callCalcom<unknown[]>("GET", `/event-types/${eventTypeId}/webhooks`)).length;
}

async function listSlots(eventTypeId: number, daysAhead = 0) {
  const formatDay = (days: number) => new Date(Date.now() + days * dayMs).toISOString().slice(0, 10);
  const query = new URLSearchParams({
    eventTypeId: String(eventTypeId),
    start: formatDay(daysAhead),
    end: formatDay(24),
    timeZone,
  });
  const days = await callCalcom<Record<string, { start: string }[]>>("GET", `/slots?${query}`, { version: slotVersion });
  return Object.values(days).flatMap((slots) => slots.map(({ start }) => start));
}

/**
 * The first free days at `time`. Specs that run together use different times. `withinHours`: how far ahead the
 * first one may be.
 */
export async function findSlots(eventTypeId: number, time: string, { daysAhead = 3, withinHours = Infinity } = {}) {
  const starts = (await listSlots(eventTypeId, daysAhead)).filter((start) => start.includes(`T${time}:`));
  const [first, second] = starts.map((start) => new Date(start).toISOString());
  if (!first || !second) throw new Error(`The test account has no free slots at ${time}`);
  if (Date.parse(first) > Date.now() + withinHours * hourMs) {
    throw new Error(`The first free slot at ${time} is more than ${withinHours} hours ahead. Run this spec on another day`);
  }
  return { first, second };
}

export async function isSlotFree(eventTypeId: number, start: string) {
  return (await listSlots(eventTypeId)).some((slot) => Date.parse(slot) === Date.parse(start));
}

export function readBooking(uid: string) {
  return callCalcom<CalcomBooking>("GET", `/bookings/${uid}`, { version: bookingVersion });
}

export function book(eventTypeId: number, start: string, { guests }: { guests?: string[] } = {}) {
  const attendee = { name: "E2E Booker", email: readVariable("E2E_BOOKER_EMAIL"), timeZone, language: "en" };
  return callCalcom<CalcomBooking>("POST", "/bookings", {
    version: bookingVersion,
    isSignedOut: true,
    body: { start, eventTypeId, attendee, guests },
  });
}

function changeBooking(uid: string, action: string, call: Omit<Call, "version">) {
  return callCalcom<CalcomBooking>("POST", `/bookings/${uid}/${action}`, { version: bookingVersion, ...call });
}

export const booker = {
  cancel: (uid: string) =>
    changeBooking(uid, "cancel", { isSignedOut: true, body: { cancellationReason: "E2E booker" } }),
  reschedule: (uid: string, start: string) => changeBooking(uid, "reschedule", { isSignedOut: true, body: { start } }),
};

export const host = {
  cancel: (uid: string) => changeBooking(uid, "cancel", { body: { cancellationReason: "E2E host" } }),
  async reschedule(uid: string, start: string) {
    const { email } = await callCalcom<{ email: string }>("GET", "/me");
    return changeBooking(uid, "reschedule", { body: { start, rescheduledBy: email } });
  },
  requestReschedule: (uid: string) => changeBooking(uid, "request-reschedule", { body: { rescheduleReason: "E2E host" } }),
};
