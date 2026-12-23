import { randomInt } from "node:crypto";
import { afterEach, beforeEach, expect, it, type MockInstance, vi } from "vitest";
import { Deadline } from "../../src/deadline.ts";
import { runSweep } from "../../src/handlers/sweep.ts";
import { useApiServer } from "./apiServer.ts";
import { mockCalcomBookings } from "./calcomBookings.ts";
import { merchantWebhook, mockCalcomEventTypes } from "./calcomServer.ts";
import { mockMonei } from "./moneiServer.ts";

const { ctx, table, connections, patchRow, patchConnection, seedSignIn, seedConnection } = useApiServer();
const { eventTypes, eventTypeSetup } = ctx;

const settings = { amount: 5000, currency: "EUR", paymentMethods: ["card", "bizum"], refundHoursBefore: 24 };
const priceLine = "MONEI · €50.00 · you get the payment link by email; pay within 2 hours";
const shownPolicy = { type: "always", blockUnconfirmedBookingsInBooker: true };
const ourTriggers = ["BOOKING_REQUESTED", "BOOKING_RESCHEDULED", "BOOKING_CANCELLED", "BOOKING_REJECTED"];

let calcom: ReturnType<typeof mockCalcomEventTypes>;
let calcomBookings: ReturnType<typeof mockCalcomBookings>;
let warnings: MockInstance<typeof console.error>;

beforeEach(() => {
  calcom = mockCalcomEventTypes();
  calcomBookings = mockCalcomBookings();
  warnings = vi.spyOn(console, "error").mockImplementation(() => undefined);
});
afterEach(() => vi.useRealTimers());

/** A connection with a MONEI key and one event type with the description "Bring your papers." */
async function seedType(fields: Record<string, unknown> = {}) {
  const { connectionId, calcomUserId } = await seedConnection();
  const eventTypeId = randomInt(1, 2 ** 40);
  const type = calcom.addType(eventTypeId, calcomUserId, { description: "Bring your papers.", ...fields });
  const target = { connectionId, eventTypeId };
  return {
    connectionId,
    calcomUserId,
    eventTypeId,
    type,
    enable: async (changes = {}) =>
      eventTypeSetup.enable({ ...target, settings: { ...settings, ...changes } }, new Deadline(20_000)),
    disable: async () => eventTypeSetup.disable(target, new Deadline(20_000)),
    sweep: async () => eventTypeSetup.sweep(target, new Deadline(20_000)),
    getRow: () => eventTypes.get(connectionId, eventTypeId),
    /** Why the merchant's list says that the type cannot take payments. */
    async readReason() {
      const connection = await connections.get(connectionId);
      if (!connection) throw new Error("The connection is missing");
      const listed = await eventTypeSetup.listEligible(connection, new Deadline(20_000));
      return listed.find(({ id }) => id === eventTypeId)?.reason;
    },
    listOurs: () => type.webhooks.filter((webhook) => webhook !== merchantWebhook),
    subscriberUrl: `https://app.example.test/api/webhooks/calcom/${connectionId}`,
  };
}

/** Moves the clock and runs the scheduled sweep. Only `Date` is faked: the timers of the calls run on. */
async function sweepAfter(minutes: number) {
  const time = Date.now() + minutes * 60_000;
  vi.useFakeTimers({ toFake: ["Date"], now: time });
  calcom.takeCalls();
  await runSweep(ctx);
}

function readLogs() {
  return warnings.mock.calls.map(([line]) => JSON.parse(String(line)) as { level: string; event: string });
}

it("sets our policy, price line and webhook, and stores the settings", async () => {
  const { enable, getRow, type, listOurs, subscriberUrl } = await seedType();
  const before = Date.now();

  expect(await enable()).toBeUndefined();

  expect(type.fields).toMatchObject({
    confirmationPolicy: { ...shownPolicy, allowHostCalendarConfirmation: false },
    description: `Bring your papers.\n\n${priceLine}`,
  });
  expect(listOurs()).toEqual([
    { id: "hook-1", subscriberUrl, active: true, triggers: ourTriggers, secret: "webhook-secret-1" },
  ]);
  const row = await getRow();
  expect(row).toMatchObject({ ...settings, status: "ok", title: "Learn the secrets of masterchief!" });
  expect(row?.enabledAt).toBeGreaterThanOrEqual(before);
});

it("gives back the policy and keeps the merchant's later text, with no price line", async () => {
  const { enable, disable, getRow, type } = await seedType();
  await enable();
  type.fields.description = `Bring your papers and an ID.\n\n${priceLine}\n\nSee you soon.`;

  expect(await disable()).toBeUndefined();

  expect(type.fields).toMatchObject({
    confirmationPolicy: { disabled: true },
    description: "Bring your papers and an ID.\n\nSee you soon.",
  });
  expect(type.webhooks).toEqual([merchantWebhook]);
  expect(await getRow()).toBeUndefined();
});

// The look for waiting bookings can take many seconds, and the merchant can save a new text meanwhile.
it("keeps the text that the merchant writes while payments are turned off", async () => {
  const { enable, disable, type } = await seedType();
  await enable();
  calcom.interruptWith((step) => {
    if (step !== "patch") return;
    calcom.interruptWith(undefined);
    type.fields.description = `Bring your papers and an ID.\n\n${priceLine}`;
  });

  expect(await disable()).toBeUndefined();

  expect(type.fields).toMatchObject({ confirmationPolicy: { disabled: true }, description: "Bring your papers and an ID." });
});

it("restores the first policy after a drift fix and a change of the settings", async () => {
  const original = {
    type: "time",
    noticeThreshold: { unit: "hours", count: 48 },
    blockUnconfirmedBookingsInBooker: false,
    allowHostCalendarConfirmation: true,
  };
  const { enable, disable, getRow, type } = await seedType({ confirmationPolicy: original });
  await enable();
  const enabledAt = (await getRow())?.enabledAt;
  type.fields.confirmationPolicy = { disabled: true };
  await sweepAfter(61);
  expect(type.fields.confirmationPolicy).toMatchObject(shownPolicy);

  expect(await enable({ amount: 6000 })).toBeUndefined();
  expect(type.fields.description).toBe(`Bring your papers.\n\n${priceLine.replace("50.00", "60.00")}`);
  // A booking made after the first enable stays ours.
  expect(await getRow()).toMatchObject({ amount: 6000, enabledAt });
  await disable();

  expect(type.fields).toMatchObject({ confirmationPolicy: original, description: "Bring your papers." });
});

// The process is gone: no later write and no lock release.
it("finishes in the next sweep a setup whose worker died after the PATCH", async () => {
  const { enable, getRow, type, listOurs } = await seedType();
  const client = table.getDocumentClient();
  const send = client.send.bind(client) as (command: unknown) => Promise<unknown>;
  let isDead = false;
  const dead = vi.spyOn(client, "send").mockImplementation((async (command: unknown) => {
    if (isDead) throw new Error("The process is gone");
    return send(command);
  }) as typeof client.send);
  calcom.interruptWith((step) => {
    if (step === "listWebhooks") isDead = true;
  });
  calcom.failNext("listWebhooks", "no answer");
  await expect(enable()).rejects.toThrow("The process is gone");
  dead.mockRestore();
  calcom.interruptWith(undefined);
  expect(type.fields.confirmationPolicy).toMatchObject(shownPolicy);
  expect(await getRow()).toMatchObject({ status: "enabling" });

  await sweepAfter(5);

  expect(await getRow()).toMatchObject({ status: "ok" });
  expect(listOurs()).toHaveLength(1);
});

it("keeps one webhook when Cal.com made it but its answer never came", async () => {
  const { enable, getRow, listOurs } = await seedType();
  calcom.failNext("createWebhook", "no answer", { isDone: true });
  await expect(enable()).rejects.toMatchObject({ kind: "retryable" });
  expect(await getRow()).toMatchObject({ status: "enabling" });

  await sweepAfter(5);

  expect(await getRow()).toMatchObject({ status: "ok" });
  expect(listOurs().map(({ id }) => id)).toEqual(["hook-1"]);
});

// Our own policy is on the type by then, and would be kept as the merchant's.
it("restores the first policy when the merchant tried twice to turn payments on", async () => {
  const { enable, disable, type } = await seedType();
  calcom.failNext("listWebhooks", 503);
  await expect(enable()).rejects.toMatchObject({ kind: "retryable" });
  expect(type.fields.confirmationPolicy).toMatchObject(shownPolicy);

  expect(await enable()).toBeUndefined();
  await disable();

  expect(type.fields.confirmationPolicy).toMatchObject({ disabled: true });
});

it("puts the type back when Cal.com refuses the webhook", async () => {
  const { enable, getRow, type } = await seedType();
  calcom.failNext("createWebhook", 400);

  await expect(enable()).rejects.toMatchObject({ kind: "refused", status: 400 });

  expect(type.fields).toMatchObject({ confirmationPolicy: { disabled: true }, description: "Bring your papers." });
  expect(await getRow()).toBeUndefined();
});

it("restores the type in the next sweep when the undo fails too", async () => {
  const { enable, getRow, type } = await seedType();
  calcom.failNext("createWebhook", 400);
  calcom.interruptWith((step) => {
    if (step !== "createWebhook") return;
    calcom.failNext("patch", 503);
  });
  await expect(enable()).rejects.toMatchObject({ name: "CalcomError" });
  expect(await getRow()).toMatchObject({ status: "restoring" });
  expect(type.fields.confirmationPolicy).toMatchObject(shownPolicy);

  await sweepAfter(5);

  expect(type.fields).toMatchObject({ confirmationPolicy: { disabled: true }, description: "Bring your papers." });
  expect(await getRow()).toBeUndefined();
});

it("sets everything up again on a type whose restore stopped after the policy", async () => {
  const { enable, disable, getRow, type, listOurs } = await seedType();
  await enable();
  calcom.failNext("listWebhooks", 503);
  await expect(disable()).rejects.toMatchObject({ kind: "retryable" });
  expect(type.fields.confirmationPolicy).toEqual({ disabled: true, allowHostCalendarConfirmation: false });
  expect(await getRow()).toMatchObject({ status: "restoring" });

  expect(await enable()).toBeUndefined();
  await sweepAfter(5);

  expect(type.fields).toMatchObject({
    confirmationPolicy: shownPolicy,
    description: `Bring your papers.\n\n${priceLine}`,
  });
  expect(listOurs()).toHaveLength(1);
  expect(await getRow()).toMatchObject({ status: "ok" });
});

it("reads an unchanged type once an hour and writes nothing to Cal.com", async () => {
  const { enable, type, getRow } = await seedType();
  await enable();

  await sweepAfter(59);
  expect(calcom.takeCalls()).toEqual([]);
  await sweepAfter(2);
  expect(calcom.takeCalls()).toEqual(["read", "listWebhooks"]);
  await sweepAfter(5);
  expect(calcom.takeCalls()).toEqual([]);

  expect(type.fields.description).toBe(`Bring your papers.\n\n${priceLine}`);
  expect(await getRow()).toMatchObject({ status: "ok" });
});

it("puts back the policy, the price line and the webhook, and copies a new title", async () => {
  const { enable, type, getRow, listOurs } = await seedType();
  await enable();
  Object.assign(type.fields, {
    title: "First visit",
    confirmationPolicy: { ...shownPolicy, allowHostCalendarConfirmation: true },
    description: `${priceLine.replace("50.00", "5.00")}\n\nNew text.\n\n${priceLine}`,
  });
  type.webhooks = [merchantWebhook];

  await sweepAfter(61);

  expect(type.fields).toMatchObject({
    confirmationPolicy: { ...shownPolicy, allowHostCalendarConfirmation: false },
    description: `${priceLine}\n\nNew text.`,
  });
  expect(listOurs().map(({ id }) => id)).toEqual(["hook-2"]);
  expect(await getRow()).toMatchObject({ status: "ok", title: "First visit" });
});

// Without its cancel trigger, or switched off, the webhook is there and tells us nothing.
it.each([
  ["switched off", { active: false }],
  ["without the cancel trigger", { triggers: ["BOOKING_REQUESTED"] }],
])("replaces our webhook when it is %s", async (_case, changes) => {
  const { enable, listOurs } = await seedType();
  await enable();
  Object.assign(listOurs()[0] ?? {}, changes);

  await sweepAfter(61);

  expect(listOurs()).toEqual([expect.objectContaining({ id: "hook-2", active: true, triggers: ourTriggers })]);
});

// Each delivery would come twice. The merchant can also delete the duplicate at the same moment.
it.each([
  ["", false],
  [" that the merchant deletes at the same moment", true],
])("keeps one webhook and drops a duplicate%s", async (_case, isGone) => {
  const { enable, type, listOurs, getRow } = await seedType();
  await enable();
  const [ours] = listOurs();
  if (!ours) throw new Error("No webhook of ours");
  type.webhooks.push({ ...ours, id: "late-1" });
  calcom.interruptWith((step) => {
    if (isGone && step === "deleteWebhook") type.webhooks = type.webhooks.filter(({ id }) => id !== "late-1");
  });

  await sweepAfter(61);

  expect(type.webhooks.map(({ id }) => id)).toEqual(["merchant-hook", "hook-1"]);
  expect(await getRow()).toMatchObject({ status: "ok" });
});

// `time` accepts a booking outside its notice without payment; without the block two bookers can pay
// for one slot.
it.each([
  ["confirmation only inside a notice", { type: "time", noticeThreshold: { unit: "hours", count: 48 }, blockUnconfirmedBookingsInBooker: true }],
  ["slots that stay open", { type: "always", blockUnconfirmedBookingsInBooker: false }],
])("replaces a policy with %s", async (_case, policy) => {
  const { enable, type } = await seedType();
  await enable();
  type.fields.confirmationPolicy = policy;

  await sweepAfter(61);

  expect(type.fields.confirmationPolicy).toEqual({ ...shownPolicy, allowHostCalendarConfirmation: false });
});

it.each(["read", "patch"] as const)("marks a type broken when Cal.com refuses a %s, and clears it later", async (step) => {
  const { enable, type, getRow } = await seedType();
  await enable();
  type.fields.confirmationPolicy = { disabled: true };
  calcom.failNext(step, 403);

  await sweepAfter(61);
  expect(await getRow()).toMatchObject({ status: "broken", reason: "refused" });
  await sweepAfter(61);

  expect(type.fields.confirmationPolicy).toMatchObject(shownPolicy);
  const row = await getRow();
  expect(row).toMatchObject({ status: "ok" });
  expect(row?.reason).toBeUndefined();
});

// Bookings go through without a payment, for good, and nobody knows.
it.each(["read", "patch"] as const)("reports once a type that is on and whose %s Cal.com refuses for an hour", async (step) => {
  const { enable, type, connectionId, eventTypeId, getRow } = await seedType();
  await enable();
  type.fields.confirmationPolicy = { disabled: true };
  calcom.failEvery(step, 403);

  for (const minutes of [61, 5, 10, 20]) await sweepAfter(minutes);
  expect(readLogs().filter(({ level }) => level === "critical")).toEqual([]);
  // A merchant who tries in vain must not start the hour again.
  await expect(enable({ amount: 6000 })).rejects.toMatchObject({ kind: "refused" });
  await sweepAfter(40);
  const alarm = expect.objectContaining({ event: "event_type_stuck", connectionId, eventTypeId: String(eventTypeId) });
  expect(readLogs().filter(({ level }) => level === "critical")).toEqual([alarm]);
  for (const minutes of [60, 60]) await sweepAfter(minutes);

  expect(readLogs().filter(({ level }) => level === "critical")).toEqual([alarm]);
  expect(await getRow()).toMatchObject({ status: "broken", reason: "refused" });
});

// With confirmation off, each booking until the next try is free.
it("tries a drift fix again after 5 minutes when Cal.com is down", async () => {
  const { enable, type, getRow } = await seedType();
  await enable();
  type.fields.confirmationPolicy = { disabled: true };
  calcom.failNext("patch", 503);

  await sweepAfter(61);
  expect(await getRow()).toMatchObject({ status: "ok" });
  await sweepAfter(5);

  expect(type.fields.confirmationPolicy).toMatchObject(shownPolicy);
});

it("takes MONEI off a type that got another payment app, and turns it on again later", async () => {
  const { enable, type, getRow } = await seedType();
  await enable();
  const firstEnabledAt = (await getRow())?.enabledAt ?? NaN;
  Object.assign(type.fields, { price: 5000, metadata: { apps: { stripe: { enabled: true, price: 5000 } } } });

  await sweepAfter(61);

  expect(type.fields).toMatchObject({ confirmationPolicy: { disabled: true }, description: "Bring your papers." });
  expect(type.webhooks).toEqual([merchantWebhook]);
  const stopped = await getRow();
  expect(stopped).toMatchObject({ status: "stopped", reason: "other_app" });
  // It has no work left: in an index it would take one of the 20 places of each sweep for good.
  expect(stopped).not.toHaveProperty("checkPK");
  expect(stopped).not.toHaveProperty("duePK");

  // The merchant's settings of today are the ones to give back, not the ones of the first enable.
  Object.assign(type.fields, { price: 0, metadata: {}, confirmationPolicy: shownPolicy });
  expect(await enable()).toBeUndefined();
  const row = await getRow();
  expect(row).toMatchObject({ status: "ok", original: { confirmationPolicy: shownPolicy } });
  expect(row?.reason).toBeUndefined();
  // Bookings made while MONEI was off are not ours.
  expect(row?.enabledAt).toBeGreaterThan(firstEnabledAt);
});

// A type that the sweep stops takes free bookings from then on.
it.each([
  ["an analytics app", { metadata: { apps: { ga4: { enabled: true, trackingId: "G-1" } } } }],
  // Cal.com keeps the price of the app that was switched off.
  ["a payment app that is off", { price: 5000, metadata: { apps: { stripe: { enabled: false, price: 5000 } } } }],
])("takes payments on a type with %s", async (_case, fields) => {
  const { enable, type, getRow } = await seedType();
  await enable();
  Object.assign(type.fields, fields);

  await sweepAfter(61);

  expect(await getRow()).toMatchObject({ status: "ok" });
  expect(type.fields.confirmationPolicy).toMatchObject(shownPolicy);
  expect(await enable()).toBeUndefined();
});

it("stops a type that was deleted in Cal.com without raising the alarm", async () => {
  const { enable, eventTypeId, getRow } = await seedType();
  await enable();
  calcom.deleteType(eventTypeId);

  for (const minutes of [61, 5, 10, 20]) await sweepAfter(minutes);
  expect(await getRow()).toMatchObject({ status: "ok" });
  await sweepAfter(40);

  expect(await getRow()).toMatchObject({ status: "stopped", reason: "deleted" });
  expect(readLogs().filter(({ level }) => level === "critical")).toEqual([]);
});

// Every later booking would be free.
it("keeps payments on for a type that Cal.com does not return once", async () => {
  const { enable, getRow } = await seedType();
  await enable();
  calcom.failNext("read", 404);

  await sweepAfter(61);
  expect(await getRow()).toMatchObject({ status: "ok" });
  await sweepAfter(5);

  expect(await getRow()).toMatchObject({ status: "ok", attempts: 0 });
});

// Cal.com goes on to hold each booking of the type, and we have no row that says so.
it("restores in the next sweep a type that Cal.com does not return once at the disable", async () => {
  const { enable, disable, getRow, type } = await seedType();
  await enable();
  calcom.failNext("read", 404);

  await expect(disable()).rejects.toThrow("404");
  await sweepAfter(0);

  expect(type.fields.confirmationPolicy).toMatchObject({ disabled: true });
  expect(type.webhooks).toEqual([merchantWebhook]);
  expect(await getRow()).toBeUndefined();
});

// Each of these charges the booker twice, or holds a slot that nobody can pay for.
it.each([
  [
    "seats",
    { seats: { seatsPerTimeSlot: 4, showAttendeeInfo: true, showAvailabilityCount: true } },
    "MONEI payments do not work with event types that have seats.",
  ],
  [
    "recurring",
    { recurrence: { interval: 1, occurrences: 10, frequency: "weekly" } },
    "MONEI payments do not work with recurring event types.",
  ],
  ["other_app", { price: 5000 }, "This event type has a price or a payment app in Cal.com. Remove them first."],
  [
    "other_app",
    { metadata: { apps: { ga4: { enabled: true }, stripe: { enabled: true, price: 5000 } } } },
    "This event type has a price or a payment app in Cal.com. Remove them first.",
  ],
  [
    "no_email",
    { bookingFields: [{ field: "email", required: false, hidden: true }] },
    "This event type must ask for an email address: the payment link goes there.",
  ],
  ["other_owner", { ownerId: 0 }, "MONEI payments work only with your own personal event types."],
])("does not take a type with the reason %s: %j", async (reason, fields, error) => {
  const { enable, type, readReason, getRow } = await seedType(fields);
  const eligible = await seedType();

  expect(await readReason()).toBe(reason);
  expect(await eligible.readReason()).toBeUndefined();

  expect(await enable()).toEqual({ status: 409, error });
  expect(type.fields).toMatchObject({ confirmationPolicy: { disabled: true }, description: "Bring your papers." });
  expect(await getRow()).toBeUndefined();
});

it("refuses to enable a type while the connection has no MONEI key", async () => {
  const { connectionId, calcomUserId } = await seedSignIn();
  calcom.addType(101, calcomUserId);

  const refusal = await eventTypeSetup.enable({ connectionId, eventTypeId: 101, settings }, new Deadline(20_000));

  expect(refusal).toEqual({ status: 409, error: "Add a MONEI API key first." });
  expect(calcom.takeCalls()).toEqual([]);
});

// MONEI answers 400 to each payment with such a value: every booking would be declined.
it.each([
  ["a price of 0", { amount: 0 }],
  ["a price above MONEI's limit", { amount: 10_000_001 }],
  ["a currency that MONEI does not take", { currency: "BRL" }],
  // The price line and the payment page must show one price, and these two have no two decimals.
  ["JPY", { currency: "JPY", paymentMethods: ["card"] }],
  ["JOD", { currency: "JOD", paymentMethods: ["card"] }],
  ["Bizum in USD", { currency: "USD" }],
  ["Multibanco", { paymentMethods: ["card", "multibanco"] }],
  ["no payment method", { paymentMethods: [] }],
  ["-1 refund hours", { refundHoursBefore: -1 }],
  ["721 refund hours", { refundHoursBefore: 721 }],
  ["1.5 refund hours", { refundHoursBefore: 1.5 }],
])("refuses settings with %s", async (_case, changes) => {
  const { enable, getRow } = await seedType();

  expect(await enable(changes)).toMatchObject({ status: 400 });
  expect(await getRow()).toBeUndefined();
});

// 0 hours refunds until the start, null never: one must not become the other.
it.each([
  [0, 0],
  [720, 720],
  [null, undefined],
])("stores a refund limit of %j as %j", async (refundHoursBefore, stored) => {
  const { enable, getRow } = await seedType();

  expect(await enable({ refundHoursBefore })).toBeUndefined();

  expect((await getRow())?.refundHoursBefore).toBe(stored);
});

// The spaces are plain ones: Intl's no-break spaces do not survive every editor.
it.each([
  ["es", "EUR", 123_456, "MONEI · 1234,56 € · recibirás el enlace de pago por correo; paga en un plazo de 2 horas"],
  ["ca", "EUR", 5000, "MONEI · 50,00 € · rebràs l'enllaç de pagament per correu; paga en un termini de 2 hores"],
  ["fr", "EUR", 123_456, "MONEI · 1 234,56 € · vous recevrez le lien de paiement par e-mail ; payez sous 2 heures"],
  ["pt-BR", "EUR", 5000, "MONEI · 50,00 € · vai receber o link de pagamento por e-mail; pague no prazo de 2 horas"],
  ["de", "PLN", 5000, "MONEI · PLN 50.00 · you get the payment link by email; pay within 2 hours"],
])("writes the price line for %s in %s", async (locale, currency, amount, expected) => {
  const { enable, connectionId, type } = await seedType({ description: "" });
  await patchConnection(connectionId, { locale });

  expect(await enable({ currency, amount, paymentMethods: ["card"] })).toBeUndefined();

  expect(type.fields.description).toBe(expected);
});

// The page shows one price, and the mail asks for another one.
it.each<[string, string, { isDone: boolean; canRead: boolean }]>([
  ["the new price when the change worked", "60.00", { isDone: true, canRead: true }],
  ["the old price when the change did not work", "50.00", { isDone: false, canRead: true }],
  ["the old price when nobody can tell whether it worked", "50.00", { isDone: true, canRead: false }],
])("ends with %s, after a change that got no answer", async (_case, price, { isDone, canRead }) => {
  const { enable, type, getRow } = await seedType();
  await enable();
  calcom.failNext("patch", "no answer", { isDone });
  calcom.interruptWith((step) => {
    if (step === "patch" && !canRead) calcom.failNext("read", 503);
  });

  const change = enable({ amount: 6000 });
  await (isDone && canRead ? change : expect(change).rejects.toMatchObject({ kind: "retryable" }));
  expect(await getRow()).toMatchObject({ amount: Number(price) * 100 });
  calcom.interruptWith(undefined);
  await sweepAfter(5);

  expect(type.fields.description).toBe(`Bring your papers.\n\n${priceLine.replace("50.00", price)}`);
  expect(await getRow()).toMatchObject({ amount: Number(price) * 100, status: "ok" });
});

// Payments must not go off because a price change failed, and the booker must pay the price shown.
it.each(["patch", "listWebhooks"] as const)("keeps payments on with the old price when a %s refuses a change", async (step) => {
  const { enable, type, listOurs, getRow } = await seedType();
  await enable();
  calcom.failNext(step, 400);

  await expect(enable({ amount: 6000, refundHoursBefore: null })).rejects.toMatchObject({ kind: "refused" });
  expect(await getRow()).toMatchObject({ ...settings, status: "ok" });
  await sweepAfter(5);

  expect(type.fields).toMatchObject({
    confirmationPolicy: shownPolicy,
    description: `Bring your papers.\n\n${priceLine}`,
  });
  expect(listOurs()).toHaveLength(1);
  expect(await getRow()).toMatchObject({ ...settings, status: "ok" });
});

// What the merchant writes around our line is theirs, also on the same line.
it.each([
  ["at the end of our line", `${priceLine}. Bring your ID.`, `NEW. Bring your ID.`, "Bring your ID."],
  ["that looks like our line", `MONEI · Bizum · tarjeta\n\n${priceLine}`, "MONEI · Bizum · tarjeta\n\nNEW", "MONEI · Bizum · tarjeta"],
  ["as bold marks", `Hello.\n\n**${priceLine}**`, "Hello.\n\n**NEW**", "Hello."],
  ["with CRLF", `Hello.\r\n\r\n${priceLine}\r\n\r\nBye.`, "Hello.\r\n\r\nNEW\r\n\r\nBye.", "Hello.\r\n\r\nBye."],
])("keeps the merchant's text %s", async (_case, description, changed, restored) => {
  const { enable, disable, type } = await seedType();
  await enable();
  type.fields.description = description;

  await enable({ amount: 6000 });
  expect(type.fields.description).toBe(changed.replace("NEW", priceLine.replace("50.00", "60.00")));
  await disable();

  expect(type.fields.description).toBe(restored);
});

it("does not turn confirmation back on when a drift check meets a disable", async () => {
  const { enable, disable, sweep, getRow, type } = await seedType();
  await enable();
  const reached = Promise.withResolvers<void>();
  const go = Promise.withResolvers<void>();
  calcom.interruptWith((step) => {
    if (step !== "deleteWebhook") return;
    reached.resolve();
    return go.promise;
  });

  const disabled = disable();
  await reached.promise;
  calcom.takeCalls();
  await sweep();
  expect(await enable()).toEqual({ status: 409, error: "This event type is being changed. Try again." });
  expect(calcom.takeCalls()).toEqual([]);
  go.resolve();
  await disabled;
  // A sweep that listed the type before the disable gets the lock only now.
  await sweep();

  expect(type.fields.confirmationPolicy).toMatchObject({ disabled: true });
  expect(type.webhooks).toEqual([merchantWebhook]);
  expect(await getRow()).toBeUndefined();
});

// The `check` index lags, so a sweep can still list a type whose restore has started.
it("goes on with the restore of a type that was listed for a drift check", async () => {
  const { enable, disable, sweep, getRow, type } = await seedType();
  await enable();
  calcom.failNext("listWebhooks", 503);
  await expect(disable()).rejects.toMatchObject({ kind: "retryable" });

  await sweep();

  expect(type.fields.confirmationPolicy).toMatchObject({ disabled: true });
  expect(type.webhooks).toEqual([merchantWebhook]);
  expect(await getRow()).toBeUndefined();
});

it("keeps a type off when an enable goes on after its lock ended and the merchant turned it off", async () => {
  const { enable, disable, getRow, type } = await seedType();
  const reached = Promise.withResolvers<void>();
  const go = Promise.withResolvers<void>();
  calcom.interruptWith((step) => {
    if (step !== "createWebhook") return;
    reached.resolve();
    return go.promise;
  });
  const enabled = enable();
  await reached.promise;
  // The lock's lease is 30 s.
  vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 31_000 });
  calcom.failNext("read", 503);
  await expect(disable()).rejects.toMatchObject({ kind: "retryable" });

  go.resolve();
  await expect(enabled).rejects.toThrow("Another worker changed the event type");
  expect(await getRow()).toMatchObject({ status: "restoring" });
  await sweepAfter(5);

  expect(type.fields.confirmationPolicy).toMatchObject({ disabled: true });
  expect(type.webhooks).toEqual([merchantWebhook]);
  expect(await getRow()).toBeUndefined();
});

// A purge later deletes the row; the type would then hold every booking and nobody could answer it.
it.each([
  ["restoring"],
  ["enabling"],
  ["ok"],
])("restores a type that is %s when its connection is disconnected", async (status) => {
  const { enable, disable, connectionId, getRow, type } = await seedType();
  if (status === "enabling") calcom.failNext("createWebhook", 503);
  await enable().catch(() => undefined);
  if (status === "restoring") {
    calcom.failNext("read", 503);
    await disable().catch(() => undefined);
  }
  expect(await getRow()).toMatchObject({ status });
  await patchConnection(connectionId, { disconnectedAt: Date.now() });

  await sweepAfter(61);

  expect(type.fields).toMatchObject({ confirmationPolicy: { disabled: true }, description: "Bring your papers." });
  expect(type.webhooks).toEqual([merchantWebhook]);
  expect(await getRow()).toBeUndefined();
});

it("refuses new settings when the merchant disconnected after the request came in", async () => {
  const { enable, connectionId, getRow, type } = await seedType();
  await enable();
  await patchConnection(connectionId, { disconnectedAt: Date.now() });

  expect(await enable({ amount: 6000 })).toEqual({
    status: 409,
    error: "This connection was disconnected. Sign in with Cal.com again.",
  });

  expect(type.fields.description).toBe(`Bring your papers.\n\n${priceLine}`);
  expect(await getRow()).toMatchObject({ amount: 5000 });
});

// The purge deletes the tokens and the rows at the same moment.
it("leaves a type alone when the purge of its connection started after the sweep listed it", async () => {
  const { enable, sweep, connectionId } = await seedType();
  await enable();
  await patchConnection(connectionId, { disconnectedAt: Date.now(), purgingAt: Date.now() });
  calcom.takeCalls();

  await sweep();

  expect(calcom.takeCalls()).toEqual([]);
});

it("does not set a type up when the merchant disconnects during the setup", async () => {
  const { enable, connectionId, getRow, type } = await seedType();
  calcom.interruptWith(async (step) => {
    if (step === "read") await patchConnection(connectionId, { disconnectedAt: Date.now() });
  });

  await expect(enable()).rejects.toThrow("The connection is gone, disconnected or being purged");

  expect(type.fields).toMatchObject({ confirmationPolicy: { disabled: true }, description: "Bring your papers." });
  expect(await getRow()).toBeUndefined();
});

// The sweep takes the 20 oldest rows: one that cannot advance must not stay in front of the others.
it("tries a failed restore again after 5, then 10 minutes, and warns without raising the alarm", async () => {
  const { enable, disable, getRow } = await seedType();
  await enable();
  calcom.failNext("read", 503);
  await expect(disable()).rejects.toMatchObject({ kind: "retryable" });

  calcom.failNext("read", 503);
  await sweepAfter(1);
  expect(calcom.takeCalls()).toEqual(["read"]);
  expect(readLogs()).toEqual([expect.objectContaining({ level: "warning", event: "sweep_row_failed" })]);
  calcom.failNext("read", 503);
  await sweepAfter(5);
  expect(calcom.takeCalls()).toEqual(["read"]);
  await sweepAfter(9);
  expect(calcom.takeCalls()).toEqual([]);
  await sweepAfter(1);

  expect(await getRow()).toBeUndefined();
});

// Our policy holds each new booking, and nobody answers them.
it("reports once a restore that does not end for an hour", async () => {
  const { enable, disable, connectionId, eventTypeId, getRow } = await seedType();
  await enable();
  calcom.failEvery("patch", 403);
  await expect(disable()).rejects.toMatchObject({ kind: "refused" });
  const stuck = expect.objectContaining({
    level: "critical",
    event: "event_type_stuck",
    connectionId,
    eventTypeId: String(eventTypeId),
  });

  for (const minutes of [0, 5, 10, 20]) await sweepAfter(minutes);
  expect(readLogs()).not.toContainEqual(stuck);
  for (const minutes of [40, 60, 60]) await sweepAfter(minutes);

  expect(readLogs().filter(({ level }) => level === "critical")).toEqual([stuck]);
  expect(await getRow()).toMatchObject({ status: "restoring" });
});

// Nobody can repair such a row in Cal.com, so it must raise the alarm.
it("raises the alarm for a row that fails for another reason than Cal.com", async () => {
  const { enable, connectionId, eventTypeId } = await seedType();
  await enable();
  await patchConnection(connectionId, { accessToken: "not a ciphertext" });

  await sweepAfter(61);

  expect(readLogs()).toContainEqual(
    expect.objectContaining({
      level: "critical",
      event: "sweep_row_failed",
      connectionId,
      rowKey: `ET#${eventTypeId}`,
    }),
  );
});

// The alarm matches the `critical` line only: a run that just rejects stops every merchant in silence.
it("raises the alarm when the sweep cannot list the connections", async () => {
  vi.spyOn(table.getDocumentClient(), "send").mockRejectedValueOnce(new Error("Throttled"));

  await expect(runSweep(ctx)).rejects.toThrow("Throttled");

  expect(readLogs()).toEqual([expect.objectContaining({ level: "critical", event: "sweep_failed" })]);
});

it("does not call Cal.com while the merchant must sign in again", async () => {
  const { enable, disable, connectionId, getRow } = await seedType();
  await enable();
  calcom.failNext("read", 503);
  await expect(disable()).rejects.toMatchObject({ kind: "retryable" });
  await patchConnection(connectionId, { status: "needs_reconnect" });

  await sweepAfter(5);
  expect(calcom.takeCalls()).toEqual([]);
  expect(await getRow()).toMatchObject({ status: "restoring" });

  await patchConnection(connectionId, { status: "active" });
  await sweepAfter(5);
  expect(await getRow()).toBeUndefined();
});

// A key change reads `keySeq` before it looks for open rows, and writes only over that value.
it("moves keySeq when a setup and when a restore starts", async () => {
  const { enable, disable, connectionId } = await seedType();
  const readKeySeq = async () => (await connections.get(connectionId))?.keySeq ?? NaN;
  const seen: number[] = [await readKeySeq()];
  calcom.interruptWith(async (step) => {
    if (step === "patch") seen.push(await readKeySeq());
  });

  await enable();
  await disable();

  // One PATCH in the setup, two in the restore.
  const [start = NaN, inSetup, inRestore] = seen;
  expect(inSetup).toBeGreaterThan(start);
  expect(inRestore).toBeGreaterThan(inSetup ?? NaN);
});

/** A type that is on since 5 days, whose merchant confirms bookings by hand without us. */
async function seedOldType(policy: Record<string, unknown> = {}) {
  const seeded = await seedType({ confirmationPolicy: { ...shownPolicy, ...policy } });
  const { moneiAccountId } = (await connections.get(seeded.connectionId)) ?? {};
  const monei = mockMonei();
  monei.addAccount("pk_test_seeded_key", { accountId: moneiAccountId ?? "", livemode: false });
  await seeded.enable();
  await patchRow(seeded.connectionId, `ET#${seeded.eventTypeId}`, { enabledAt: Date.now() - 5 * 24 * 3_600_000 });
  const addBooking = (uid: string, madeAt: number) =>
    calcomBookings.add(uid, {
      hostId: seeded.calcomUserId,
      eventTypeId: seeded.eventTypeId,
      createdAt: new Date(madeAt).toISOString(),
      start: new Date(Date.now() + 30 * 24 * 3_600_000).toISOString(),
    });
  const getBooking = (uid: string) => ctx.bookings.get(seeded.connectionId, uid);
  return { ...seeded, monei, addBooking, getBooking };
}

// The page would go back to the old price while the row takes the new one.
it("shows and stores the new price when the merchant tries again after a change that got no answer", async () => {
  const { enable, type, getRow } = await seedType();
  await enable();
  calcom.failNext("patch", "no answer", { isDone: true });
  calcom.interruptWith((step) => {
    if (step === "patch") calcom.failNext("read", 503);
  });
  await expect(enable({ amount: 6000 })).rejects.toMatchObject({ kind: "retryable" });
  calcom.interruptWith(undefined);

  await enable({ amount: 6000 });

  expect(type.fields.description).toBe(`Bring your papers.\n\n${priceLine.replace("50.00", "60.00")}`);
  expect(await getRow()).toMatchObject({ amount: 6000, status: "ok" });
});

// The booker is asked for a price that the page never showed, with a refund rule that never was.
it("gives a booking that comes during a refused change the old price and refund rule", async () => {
  const { connectionId, enable, monei, addBooking, getBooking } = await seedOldType();
  calcom.failNext("patch", 400);
  calcom.interruptWith(async (step) => {
    if (step !== "patch") return;
    addBooking("bk1", Date.now());
    await ctx.bookingPayments.onBookingChanged(connectionId, "bk1", { isCancel: false }, new Deadline(20_000));
  });

  await expect(enable({ amount: 6000, refundHoursBefore: null })).rejects.toMatchObject({ kind: "refused" });

  expect(await getBooking("bk1")).toMatchObject({ amount: 5000, refundHoursBefore: 24 });
  expect(monei.getBodies("create")).toMatchObject([{ amount: 5000 }]);
});

// A slot held with no link and no decline after the merchant turned MONEI off.
it("gives each booking that still waits its link when the merchant turns a type off", async () => {
  const { connectionId, disable, monei, addBooking, getBooking, getRow } = await seedOldType();
  addBooking("bkOld", Date.now() - 4 * 24 * 3_600_000);
  addBooking("bkNew", Date.now());
  calcomBookings.interruptWith(async (step) => {
    // Its webhook comes while the type is being restored.
    if (step !== "list") return;
    await ctx.bookingPayments.onBookingChanged(connectionId, "bkNew", { isCancel: false }, new Deadline(20_000));
  });

  expect(await disable()).toBeUndefined();
  expect(await getRow()).toBeUndefined();
  await sweepAfter(5);

  for (const uid of ["bkOld", "bkNew"]) {
    const row = await getBooking(uid);
    expect(row).toMatchObject({ state: "pending", amount: 5000 });
    expect(row?.linkSentAt).toBeDefined();
  }
  expect(monei.listCalls("link")).toHaveLength(2);
});

// The earlier booking moves to one of the two, and after the restore nobody looks for the other.
it("gives both bookings after one reschedule their row before a restore ends", async () => {
  const { connectionId, disable, monei, addBooking, getBooking, getRow, listOurs } = await seedOldType();
  addBooking("bk1", Date.now());
  await ctx.bookingPayments.onBookingChanged(connectionId, "bk1", { isCancel: false }, new Deadline(20_000));
  calcomBookings.reschedule("bk1", "bk2");
  calcomBookings.reschedule("bk1", "bk3", { toUid: "bk2" });

  await expect(disable()).rejects.toMatchObject({ kind: "retryable" });
  expect(await getRow()).toMatchObject({ status: "restoring" });
  expect(listOurs()).toHaveLength(1);
  for (let count = 0; count < 3; count += 1) await sweepAfter(5);

  expect(await getBooking("bk2")).toMatchObject({ state: "pending", chainId: "bk1" });
  expect(await getBooking("bk3")).toMatchObject({ state: "pending", chainId: "bk3" });
  expect(monei.listCalls("link")).toHaveLength(2);
  expect(await getRow()).toBeUndefined();
  expect(listOurs()).toEqual([]);
});

// The webhook is our only sign of a booking that nobody listed, and the merchant answers later ones.
it.each<[string, () => void]>([
  ["did not load", () => calcomBookings.failNext("list", 503)],
  [
    "had a booking that we could not read",
    () => {
      let listCount = 0;
      calcomBookings.setStatus("bkOurs", "pending", { start: "soon" });
      calcomBookings.interruptWith((step) => {
        // Read in full from the second list on.
        if (step === "list") listCount += 1;
        if (listCount === 2) calcomBookings.setStatus("bkOurs", "pending", { start: "2027-03-01T10:00:00.000Z" });
      });
    },
  ],
])("keeps the webhook while the list of waiting bookings %s, and leaves later bookings alone", async (_case, spoil) => {
  const { disable, type, addBooking, getBooking, getRow, listOurs } = await seedOldType();
  addBooking("bkOurs", Date.now());
  spoil();

  await expect(disable()).rejects.toMatchObject({ kind: "retryable" });

  expect(type.fields.confirmationPolicy).toMatchObject(shownPolicy);
  expect(await getRow()).toMatchObject({ status: "restoring" });
  expect(listOurs()).toHaveLength(1);
  addBooking("bkMerchant", Date.now() + 60_000);
  await sweepAfter(5);

  expect(await getBooking("bkOurs")).toMatchObject({ state: "pending" });
  expect(await getBooking("bkMerchant")).toBeUndefined();
  expect(listOurs()).toEqual([]);
  expect(await getRow()).toBeUndefined();
});

// The merchant answers these bookings by hand, and we would ask for money and decline them at the deadline.
it.each<[string, (seeded: Awaited<ReturnType<typeof seedOldType>>) => Promise<unknown>]>([
  ["the next sweep", () => sweepAfter(5)],
  ["a new disable", ({ disable }) => disable()],
  ["a new enable", ({ enable }) => enable()],
])("leaves a booking alone that came after a disable whose PATCH got no answer, by %s", async (_case, goOn) => {
  const seeded = await seedOldType({ allowHostCalendarConfirmation: true });
  const { disable, addBooking, getBooking } = seeded;
  addBooking("bkOurs", Date.now());
  calcom.failNext("patch", "no answer", { isDone: true });
  await expect(disable()).rejects.toMatchObject({ kind: "retryable" });
  addBooking("bkMerchant", Date.now() + 60_000);
  vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 2 * 60_000 });

  await goOn(seeded);

  expect(await getBooking("bkOurs")).toMatchObject({ state: "pending" });
  expect(await getBooking("bkMerchant")).toBeUndefined();
});

// The disconnect turned payments off, but the type stays on until its next drift check.
it("leaves a booking alone that came after a disconnect that found the type locked", async () => {
  const { connectionId, calcomUserId, eventTypeId, addBooking, getBooking, getRow } = await seedOldType({
    allowHostCalendarConfirmation: true,
  });
  addBooking("bkOurs", Date.now());
  vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 60_000 });
  await patchConnection(connectionId, { disconnectedAt: Date.now() });
  addBooking("bkMerchant", Date.now() + 60_000);
  vi.setSystemTime(Date.now() + 2 * 60_000);

  await ctx.bookingPayments.onBookingChanged(connectionId, "bkMerchant", { isCancel: false }, new Deadline(20_000));
  expect(await getBooking("bkMerchant")).toBeUndefined();
  // The merchant signs in again before the restore is complete.
  calcom.failNext("patch", 503);
  await expect(eventTypeSetup.sweep({ connectionId, eventTypeId }, new Deadline(20_000))).rejects.toMatchObject({ kind: "retryable" });
  await seedSignIn(calcomUserId);
  await sweepAfter(5);

  expect(await getBooking("bkOurs")).toMatchObject({ state: "pending" });
  expect(await getBooking("bkMerchant")).toBeUndefined();
  expect(await getRow()).toBeUndefined();
});

// The disconnect finds the lock held, and the holder still knows the connection as it was before.
it("leaves a booking alone that came after a disconnect in the middle of a run that stops the type", async () => {
  const { connectionId, sweep, type, addBooking, getBooking, getRow } = await seedOldType();
  addBooking("bkOurs", Date.now());
  type.fields.price = 5000;
  vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 60_000 });
  calcom.interruptWith(async (step) => {
    if (step !== "read") return;
    calcom.interruptWith(undefined);
    await connections.disconnect(connectionId);
    addBooking("bkMerchant", Date.now() + 60_000);
    vi.setSystemTime(Date.now() + 2 * 60_000);
  });

  await sweep();

  expect(await getRow()).toMatchObject({ status: "stopped" });
  expect(await getBooking("bkOurs")).toMatchObject({ state: "pending" });
  expect(await getBooking("bkMerchant")).toBeUndefined();
});

// The new `enabledAt` hides it from every later scan: a slot held with no link and no decline.
it("finds a booking of before the restore when the merchant turns the type on again", async () => {
  const { enable, disable, addBooking, getBooking } = await seedOldType();
  addBooking("bkLost", Date.now() - 24 * 3_600_000);
  calcomBookings.failNext("list", 503);
  await expect(disable()).rejects.toMatchObject({ kind: "retryable" });
  addBooking("bkMerchant", Date.now() + 1);

  expect(await enable()).toBeUndefined();

  expect(await getBooking("bkLost")).toMatchObject({ state: "pending", amount: 5000 });
  expect(await getBooking("bkMerchant")).toBeUndefined();
});

it("keeps the text that the merchant writes while they turn the type on again before the restore ended", async () => {
  const { enable, disable, type } = await seedType();
  await enable();
  calcomBookings.failNext("list", 503);
  await expect(disable()).rejects.toMatchObject({ kind: "retryable" });
  calcomBookings.interruptWith(() => {
    type.fields.description = `Bring your papers and an ID.\n\n${priceLine}`;
  });

  expect(await enable({ amount: 6000 })).toBeUndefined();

  expect(type.fields.description).toBe(`Bring your papers and an ID.\n\n${priceLine.replace("50.00", "60.00")}`);
});
