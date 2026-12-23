import nock from "nock";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { BookingRow } from "../../src/db/bookings.ts";
import { calcomApi, readCalcomFixture } from "./apiServer.ts";
import { minute, useBookings } from "./bookingServer.ts";
import { merchantWebhook, mockCalcomEventTypes } from "./calcomServer.ts";
import { seedPayment } from "./rows.ts";

const server = useBookings();
const { ctx, call, connections, patchRow, patchConnection, seedConnection, seedMerchant, buildCookie } = server;
const { bookings, eventTypes } = ctx;

const settings = { amount: 5000, currency: "EUR", paymentMethods: ["card", "bizum"], refundHoursBefore: 24 };
const priceLine = "MONEI · €50.00 · you get the payment link by email; pay within 2 hours";
const onView = { ...settings, status: "ok" };

let calcom: ReturnType<typeof mockCalcomEventTypes>;
beforeEach(() => {
  calcom = mockCalcomEventTypes();
});

/** The settings page of a signed-in merchant. */
async function openPage({ connectionId, calcomUserId }: { connectionId: string; calcomUserId: number }) {
  const cookie = await buildCookie(connectionId);
  async function read(path: string) {
    const response = await call("GET", path, { cookie });
    expect(response.status).toBe(200);
    return response.json();
  }
  return {
    connectionId,
    cookie,
    addType: (id: number, fields: Record<string, unknown> = {}) =>
      calcom.addType(id, calcomUserId, { title: `Type ${id}`, description: "Bring your papers.", ...fields }),
    turnOn: (id: number | string, changes: Record<string, unknown> = {}) =>
      call("PUT", `/api/event-types/${id}`, { cookie, body: { ...settings, ...changes } }),
    turnOff: (id: number | string) => call("DELETE", `/api/event-types/${id}`, { cookie }),
    disconnect: () => call("DELETE", "/api/connection", { cookie }),
    listTypes: () => read("/api/event-types") as Promise<{ calcom: string; eventTypes: { id: number }[] }>,
    listBookings: async () => ((await read("/api/bookings")) as { bookings: Record<string, unknown>[] }).bookings,
    getRow: (id: number) => eventTypes.get(connectionId, id),
  };
}

const openNewPage = async () => openPage(await seedConnection());

describe("the event types", () => {
  it("turns payments on, changes the price, and turns them off", async () => {
    const { addType, turnOn, turnOff, listTypes } = await openNewPage();
    const type = addType(201);

    expect((await turnOn(201)).status).toBe(204);
    expect(type.fields.description).toBe(`Bring your papers.\n\n${priceLine}`);
    expect(await listTypes()).toEqual({ calcom: "ok", eventTypes: [{ id: 201, title: "Type 201", payments: onView }] });

    expect((await turnOn(201, { amount: 6000, refundHoursBefore: null })).status).toBe(204);
    // Shown as 0, the merchant would read that a cancel is paid back until the start.
    expect(await listTypes()).toMatchObject({
      eventTypes: [{ payments: { status: "ok", amount: 6000, refundHoursBefore: null } }],
    });

    expect((await turnOff(201)).status).toBe(204);
    expect(type.fields).toMatchObject({ confirmationPolicy: { disabled: true }, description: "Bring your papers." });
    expect(await listTypes()).toEqual({ calcom: "ok", eventTypes: [{ id: 201, title: "Type 201" }] });
  });

  // A merchant who does not see why a type is off, or that one is stuck. `stopped` rows are in no index.
  it("says why a type cannot take payments, and what happened to each one that did", async () => {
    const { connectionId, addType, turnOn, listTypes } = await openNewPage();
    addType(201, { seats: { seatsPerTimeSlot: 5 } });
    for (const id of [202, 203, 204]) {
      addType(id);
      await turnOn(id);
    }
    await patchRow(connectionId, "ET#202", { status: "broken", reason: "refused" });
    await patchRow(connectionId, "ET#203", { status: "restoring" });
    await patchRow(connectionId, "ET#204", { status: "stopped", reason: "deleted" });
    calcom.deleteType(204);

    expect(await listTypes()).toEqual({
      calcom: "ok",
      eventTypes: [
        { id: 201, title: "Type 201", unavailable: "MONEI payments do not work with event types that have seats." },
        {
          id: 202,
          title: "Type 202",
          payments: {
            ...onView,
            status: "broken",
            reason: "The MONEI settings for this event type are not complete in Cal.com.",
          },
        },
        { id: 203, title: "Type 203", payments: { ...onView, status: "restoring" } },
        {
          id: 204,
          title: "Type 204",
          unavailable: "This event type does not exist in Cal.com any more.",
          payments: { ...onView, status: "stopped", reason: "This event type does not exist in Cal.com any more." },
        },
      ],
    });
  });

  // An empty list reads as "nothing takes payments" at the moment when the merchant must act.
  it.each([
    ["Cal.com does not answer", "unavailable", () => nock(calcomApi).get("/v2/event-types").reply(500)],
    [
      "the access has ended",
      "needs_reconnect",
      (connectionId: string) => patchConnection(connectionId, { status: "needs_reconnect" }),
    ],
  ])("still lists the types with payments when %s", async (_case, answer, breakAccess) => {
    const { connectionId, addType, turnOn, listTypes } = await openNewPage();
    addType(201);
    addType(202);
    await turnOn(201);
    nock.cleanAll();
    await breakAccess(connectionId);

    expect(await listTypes()).toEqual({
      calcom: answer,
      eventTypes: [{ id: 201, title: "Type 201", payments: onView }],
    });
  });

  it.each([
    ["bad settings", {}, { amount: 0 }, 400, "Enter a price above 0."],
    [
      "a type with seats",
      { seats: { seatsPerTimeSlot: 5 } },
      {},
      409,
      "MONEI payments do not work with event types that have seats.",
    ],
  ])("shows why it refuses %s", async (_case, fields, changes, status, error) => {
    const { addType, turnOn, getRow } = await openNewPage();
    addType(201, fields);

    const response = await turnOn(201, changes);

    expect(response.status).toBe(status);
    expect(await response.json()).toEqual({ error });
    expect(await getRow(201)).toBeUndefined();
  });

  // "Try again later" for settings that Cal.com refuses each time, or a wrong price blamed for an outage.
  it.each([
    [400, 502, "The MONEI settings for this event type could not be saved in Cal.com. Check the event type there, then try again."],
    [503, 503, "Cal.com is not available right now. Try again later."],
  ])("tells a refusal from an outage when Cal.com answers %i", async (answer, status, error) => {
    const { addType, turnOn } = await openNewPage();
    addType(201);
    calcom.failNext("patch", answer);

    const response = await turnOn(201);

    expect(response.status).toBe(status);
    expect(await response.json()).toEqual({ error });
  });

  it("answers an outage while it turns payments off, and finishes later", async () => {
    const { addType, turnOn, turnOff, getRow } = await openNewPage();
    addType(201);
    await turnOn(201);
    calcom.failNext("read", 503);

    expect((await turnOff(201)).status).toBe(503);
    expect(await getRow(201)).toMatchObject({ status: "restoring" });

    await server.sweepAfter(5 * minute);
    expect(await getRow(201)).toBeUndefined();
  });

  // `Number` reads these as 0, 513, 200 and -201, and a long id loses its last digits: another type changes.
  it.each(["0", "0x201", "2e2", "-201", "12345678901234567890"])("does not know the type %s", async (id) => {
    const { turnOn, turnOff } = await openNewPage();

    expect((await turnOn(id)).status).toBe(404);
    expect((await turnOff(id)).status).toBe(404);
    expect(calcom.takeCalls()).toEqual([]);
  });
});

describe("the bookings", () => {
  const pages = async () => {
    const merchant = await seedMerchant();
    return { ...merchant, ...(await openPage(merchant)) };
  };

  it("shows what a booking needs and leads to the page of its current payment", async () => {
    const { request, visitRetry, listBookings } = await pages();
    await request("bk1");
    server.monei.change("pay-1", { status: "EXPIRED" });
    await visitRetry("bk1");

    // The whole view: no booker data, no key and no internals.
    expect(await listBookings()).toEqual([
      {
        uid: "bk1",
        title: "Consultation",
        start: Date.UTC(2027, 2, 1, 10),
        amount: 5000,
        currency: "EUR",
        state: "pending",
        deadlineAt: Date.UTC(2027, 1, 1, 11),
        linkSentAt: Date.UTC(2027, 1, 1, 9),
        isSendingLink: false,
        payUrl: "https://secure.monei.com/payments/pay-2",
        isRefunding: false,
        failedRefunds: [],
      },
    ]);
  });

  it("says why a link was not sent", async () => {
    const { add, sendWebhook, listBookings } = await pages();
    add("bk1");
    server.monei.failNext("link", 400);
    await sendWebhook("bk1");

    const [booking] = await listBookings();

    expect(booking).toMatchObject({ state: "pending", linkError: "The request was refused", isSendingLink: false });
    expect(booking).not.toHaveProperty("linkSentAt");
  });

  // An alarm for each new booking, or none for a booker who never gets a link.
  it("says that a link is on its way until it is late", async () => {
    const { add, sendWebhook, listBookings } = await pages();
    add("bk1");
    server.monei.failNext("create", 503);
    await sendWebhook("bk1");

    expect(await listBookings()).toMatchObject([{ state: "pending", isSendingLink: true }]);
    vi.setSystemTime(Date.UTC(2027, 1, 1, 9, 14));
    expect(await listBookings()).toMatchObject([{ isSendingLink: true }]);
    vi.setSystemTime(Date.UTC(2027, 1, 1, 9, 15));
    expect(await listBookings()).toMatchObject([{ isSendingLink: false }]);
  });

  // The merchant waits for a link that we cannot send before they sign in again.
  it("does not say that a link is on its way without access to Cal.com", async () => {
    const { connectionId, add, sendWebhook, listBookings } = await pages();
    add("bk1");
    server.monei.failNext("create", 503);
    await sendWebhook("bk1");
    await patchConnection(connectionId, { status: "needs_reconnect" });

    expect(await listBookings()).toMatchObject([{ state: "pending", isSendingLink: false }]);
  });

  // The merchant sends the link again, and the booker pays for a booking that is over or cannot be confirmed.
  it.each<[string, (connectionId: string) => Promise<void> | void]>([
    ["is paid", (id) => patchRow(id, "BK#bk1", { state: "confirmed" })],
    ["is past its deadline", (id) => patchRow(id, "BK#bk1", { deadlineAt: Date.UTC(2027, 1, 1, 9) })],
    ["waits for a new sign-in", (id) => patchConnection(id, { status: "needs_reconnect" })],
  ])("gives no payment page for a booking that %s", async (_case, change) => {
    const { connectionId, request, listBookings } = await pages();
    await request("bk1");
    await change(connectionId);

    const [booking] = await listBookings();
    expect(booking).toMatchObject({ uid: "bk1", linkSentAt: expect.any(Number) });
    expect(booking).not.toHaveProperty("payUrl");
  });

  // The page says "Cancelled and refunded", and the booker has no money back yet.
  it("says that a refund is on its way until MONEI made it", async () => {
    const { request, pay, sendWebhook, listBookings } = await pages();
    await request("bk1");
    await pay("pay-1");
    server.calcom.setStatus("bk1", "rejected");
    server.monei.failNext("refund", 503);
    await sendWebhook("bk1", { isCancel: true });

    expect(await listBookings()).toMatchObject([{ state: "cancelled_refunded", isRefunding: true, failedRefunds: [] }]);
    await server.sweepAfter(5 * minute);
    expect(await listBookings()).toMatchObject([{ state: "cancelled_refunded", isRefunding: false, failedRefunds: [] }]);
  });

  // The money of a first attempt that came in late stays with the merchant, and nobody knows.
  it("names a failed refund of an attempt that another payment replaced, also on a moved booking", async () => {
    const { connectionId, request, visitRetry, pay, sendWebhook, listBookings } = await pages();
    await request("bk1");
    server.monei.change("pay-1", { status: "EXPIRED" });
    await visitRetry("bk1");
    await pay("pay-2");
    server.calcom.reschedule("bk1", "bk2");
    await sendWebhook("bk2");
    await patchRow(connectionId, "PAY#pay-1", { refund: "refund_failed" });

    expect(await listBookings()).toMatchObject([
      { uid: "bk2", state: "confirmed", isRefunding: false, failedRefunds: ["pay-1"] },
    ]);
  });

  it("lists the newest 100 first, and the older ones that wait for a payment or whose refund failed", async () => {
    const { connectionId, listBookings } = await pages();
    const fields = { eventTypeId: 101, start: 1, title: "T", amount: 1, currency: "EUR", paymentMethods: ["card"], deadlineAt: 1 };
    for (let number = 1; number <= 103; number += 1) {
      const uid = `bk${number}`;
      await bookings.create(connectionId, uid, { ...fields, chainId: uid });
      // Together more than the 1 MB that one page of a query holds.
      await patchRow(connectionId, `BK#${uid}`, {
        createdAt: number,
        linkError: "x".repeat(11_000),
        ...(number !== 3 && { state: "confirmed" }),
      });
    }
    await seedPayment(ctx, connectionId, "payOld", { uid: "bk2", chainId: "bk2", moneiAccountId: "acct", mode: "test" });
    await patchRow(connectionId, "PAY#payOld", { refund: "refund_failed" });

    const uids = (await listBookings()).map(({ uid }) => uid);

    expect(uids).toHaveLength(102);
    expect(uids.slice(0, 2)).toEqual(["bk103", "bk102"]);
    expect(uids.slice(-2)).toEqual(["bk3", "bk2"]);
  });
});

// One merchant reads or changes the setup of another.
it("keeps every route on the connection of the session", async () => {
  const other = await seedMerchant();
  const otherPage = await openPage(other);
  const otherType = otherPage.addType(201);
  await otherPage.turnOn(201);
  await other.request("bkOther");
  const before = [await otherPage.getRow(201), await other.getBooking("bkOther"), await other.getConnection()];
  const { turnOn, turnOff, listTypes, listBookings, disconnect, getRow } = await openNewPage();

  expect(await (await turnOn(201)).json()).toEqual({ error: "MONEI payments work only with your own personal event types." });
  expect((await turnOff(201)).status).toBe(204);
  expect((await listTypes()).eventTypes).not.toContainEqual(expect.objectContaining({ payments: expect.anything() }));
  expect(await listBookings()).toEqual([]);
  expect((await disconnect()).status).toBe(200);

  expect(await getRow(201)).toBeUndefined();
  expect([await otherPage.getRow(201), await other.getBooking("bkOther"), await other.getConnection()]).toEqual(before);
  expect(otherType.fields.description).toBe(`Bring your papers.\n\n${priceLine}`);
  expect(otherType.webhooks).toHaveLength(2);
});

describe("disconnect", () => {
  // A type that stays as it was holds each new booking, and nobody answers it.
  it("puts back every type that it can, deletes only our webhooks and leaves the rest to the sweep", async () => {
    const { connectionId, cookie, addType, turnOn, disconnect, getRow } = await openNewPage();
    const [, failing, busy, last] = [201, 202, 203, 204].map((id) => addType(id));
    for (const id of [201, 202, 203, 204]) await turnOn(id);
    calcom.deleteType(201);
    calcom.failNext("read", 500);
    const before = await connections.get(connectionId);

    const outcome = await ctx.locks.runWithLock(connectionId, "et#203", disconnect);
    if (outcome === "held") throw new Error("The type is locked already");
    const response = outcome.value;

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ unfinished: ["Type 201", "Type 202", "Type 203"], needsReconnect: false });
    expect(response.headers.get("set-cookie")).toMatch(/^__Host-calcom-session=; Max-Age=0;/);
    expect(last?.fields).toMatchObject({ confirmationPolicy: { disabled: true }, description: "Bring your papers." });
    expect(last?.webhooks).toEqual([merchantWebhook]);
    // Cal.com can fail to show a type for a moment, so a deleted one is left to the sweep too.
    expect(await getRow(201)).toMatchObject({ status: "restoring" });
    expect(await getRow(202)).toMatchObject({ status: "restoring" });
    // The tokens and the key are needed for what is still open.
    expect(await connections.get(connectionId)).toEqual({
      ...before,
      keySeq: expect.any(Number),
      disconnectedAt: Date.UTC(2027, 1, 1, 9),
    });
    expect((await call("GET", "/api/connection", { cookie })).status).toBe(401);

    await server.sweepAfter(61 * minute);

    for (const type of [failing, busy]) {
      expect(type?.fields).toMatchObject({ confirmationPolicy: { disabled: true }, description: "Bring your papers." });
      expect(type?.webhooks).toEqual([merchantWebhook]);
    }
  });

  // The merchant leaves, and nobody tells them that their event types still hold each booking.
  it("disconnects without access to Cal.com, and says which types the merchant must change", async () => {
    const { connectionId, addType, turnOn, disconnect, getRow } = await openNewPage();
    addType(201);
    await turnOn(201);
    calcom.failNext("read", 401);
    const refused = readCalcomFixture("error-invalid-grant");
    nock(calcomApi).post("/v2/auth/oauth2/token").reply(refused.status, refused.body);

    const response = await disconnect();

    expect(await response.json()).toEqual({ unfinished: ["Type 201"], needsReconnect: true });
    expect(await getRow(201)).toMatchObject({ status: "restoring" });
    expect(await connections.get(connectionId)).toMatchObject({
      status: "needs_reconnect",
      disconnectedAt: Date.UTC(2027, 1, 1, 9),
    });
  });

  // `enable` that began before would leave a type on that nobody answers for.
  it("starts no setup that comes in while it runs", async () => {
    const { addType, turnOn, disconnect, getRow } = await openNewPage();
    addType(201);
    const late = addType(202);
    await turnOn(201);
    let refused: Promise<Response> | undefined;
    calcom.interruptWith((step) => {
      if (step === "patch") refused ??= turnOn(202);
    });

    expect((await disconnect()).status).toBe(200);

    expect((await refused)?.status).toBe(401);
    expect(late.fields.confirmationPolicy).toEqual({ disabled: true });
    expect(await getRow(202)).toBeUndefined();
  });

  // Money taken after the merchant left, and never confirmed or returned.
  it("confirms a booking that is paid after it", async () => {
    const merchant = await seedMerchant();
    const { addType, disconnect } = await openPage(merchant);
    const type = addType(101);
    await merchant.request("bk1");
    server.monei.change("pay-1", { status: "SUCCEEDED" });

    expect(await (await disconnect()).json()).toEqual({ unfinished: [], needsReconnect: false });
    expect(type.webhooks).toEqual([merchantWebhook]);
    const callback = await call("POST", `/api/callbacks/monei/${merchant.connectionId}`, {
      origin: undefined,
      body: { id: "pay-1" },
    });

    expect(callback.status).toBe(200);
    expect(await merchant.getBooking("bk1")).toMatchObject({ state: "confirmed" } satisfies Partial<BookingRow>);
    expect(server.calcom.listCalls("confirm")).toEqual(["bk1"]);
    expect(server.monei.get("pay-1").status).toBe("SUCCEEDED");
  });
});
