import { BatchWriteCommand, GetCommand, QueryCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { describe, expect, it, vi } from "vitest";
import { Deadline } from "../../src/deadline.ts";
import { hour, minute, useBookings } from "./bookingServer.ts";
import { bookingFields } from "./rows.ts";

const day = 24 * hour;
const server = useBookings();
const { ctx, table, connections, patchRow, patchConnection, seedMerchant, seedSignIn, sweepAfter, stopAfterWrite, listLogs } = server;

type Merchant = Awaited<ReturnType<typeof seedMerchant>>;

/** `count` bookings of one merchant, each with its own booker and its link. */
async function requestMany({ request }: Merchant, count: number) {
  for (let index = 1; index <= count; index += 1) {
    const email = `booker${index}@example.com`;
    await request(`bk${index}`, { attendees: [{ email, timeZone: "Europe/Madrid", language: "en" }] });
  }
}

/** A booking that was paid and rejected, whose refund MONEI did not take. */
async function seedRefunding({ request, pay, sendWebhook }: Merchant, uid: string) {
  await request(uid);
  const paymentId = server.monei.listCalls("create").at(-1) ?? "";
  await pay(paymentId);
  server.calcom.setStatus(uid, "rejected");
  server.monei.failNext("refund", 503);
  await sendWebhook(uid, { isCancel: true });
  return paymentId;
}

describe("the order of work", () => {
  // Slow re-reads would use up the run and delay declines and refunds. A cut of the re-reads at 20 would
  // find a cancel hours late.
  it("reads 20 due rows, and then every check", async () => {
    const { connectionId, add } = await seedMerchant();
    for (let index = 1; index <= 44; index += 1) {
      const uid = `bk${index}`;
      const [list, partition] = index <= 22 ? ["check", "CHECK"] : ["due", "DUE"];
      add(uid, { status: "accepted" });
      await ctx.bookings.create(connectionId, uid, { ...bookingFields, chainId: uid });
      await patchRow(connectionId, `BK#${uid}`, {
        state: "confirmed",
        paymentId: `pay-${index}`,
        // Each one's own keys only: a row is in one of the two lists.
        duePK: "NONE",
        dueSK: "NONE",
        [`${list}PK`]: `${partition}#${connectionId}`,
        [`${list}SK`]: `000180147000${String(index).padStart(4, "0")}#BK#${uid}`,
      });
    }

    await sweepAfter(0);

    const reads = server.calcom.listCalls("read").map((uid) => Number(uid.slice(2)));
    expect(reads.slice(0, 20)).toEqual(Array.from({ length: 20 }, (_, index) => index + 23));
    expect(reads.slice(20)).toEqual(Array.from({ length: 22 }, (_, index) => index + 1));
  });

  // A blocked row written back at its old time is always first in line.
  it.each<[string, (connectionId: string) => Promise<void>]>([
    [
      "whose payments are still being processed after the deadline",
      async () => {
        for (let index = 1; index <= 25; index += 1) {
          server.monei.change(`pay-${index}`, { status: "PENDING_PROCESSING" });
        }
      },
    ],
    [
      "that wait for a new Cal.com sign-in",
      (connectionId) => patchConnection(connectionId, { status: "needs_reconnect" }),
    ],
  ])("makes a refund behind 25 rows %s in the second run", async (_case, block) => {
    const merchant = await seedMerchant();
    await requestMany(merchant, 25);
    const paymentId = await seedRefunding(merchant, "bkRefund");
    // The refund is due after the deadlines of the others.
    await patchRow(merchant.connectionId, `PAY#${paymentId}`, { dueSK: `0001801479600001#PAY#${paymentId}` });
    await block(merchant.connectionId);

    await sweepAfter(2 * hour + minute);
    expect(await merchant.getPayment(paymentId)).toMatchObject({ refund: "refunding" });
    await sweepAfter(minute);

    expect(await merchant.getPayment(paymentId)).toMatchObject({ refund: "refunded" });
  });

  // The Lambda timeout ends a run without a log.
  it("stops with a connection after 60 seconds, and goes on in the next run", async () => {
    const merchant = await seedMerchant();
    await requestMany(merchant, 3);
    let extraMs = 0;
    const now = performance.now.bind(performance);
    vi.spyOn(performance, "now").mockImplementation(() => now() + extraMs);
    server.calcom.interruptWith((step) => {
      if (step === "decline") extraMs += 31_000;
    });

    await sweepAfter(2 * hour);
    expect(server.calcom.listCalls("decline")).toEqual(["bk1", "bk2"]);
    server.calcom.interruptWith(undefined);
    await sweepAfter(5 * minute);

    expect(server.calcom.listCalls("decline")).toEqual(["bk1", "bk2", "bk3"]);
  });

  // Only the run's own time stops a connection that gets its turn late.
  it("starts no work on the connections that are left after 200 seconds", async () => {
    for (let count = 1; count <= 11; count += 1) await (await seedMerchant()).request(`bk${count}`);
    let extraMs = 0;
    const now = performance.now.bind(performance);
    vi.spyOn(performance, "now").mockImplementation(() => now() + extraMs);
    server.calcom.interruptWith((step) => {
      if (step === "decline" && extraMs === 0) extraMs = 201_000;
    });
    const sent = vi.spyOn(table.getDocumentClient(), "send");

    await sweepAfter(2 * hour);
    const readLists = sent.mock.calls
      .map(([command]) => command as unknown)
      .filter((command) => command instanceof QueryCommand && command.input.IndexName === "due");
    // Ten work at once, and the eleventh gets no turn any more.
    expect(readLists).toHaveLength(10);
    server.calcom.interruptWith(undefined);
    await sweepAfter(5 * minute);

    expect(new Set(server.calcom.listCalls("decline")).size).toBe(11);
  });
});

describe("failures and alarms", () => {
  // The alarm of the first kind would come again with each sweep.
  it("keeps both alerts when two workers save different ones at the same moment", async () => {
    const { connectionId } = await seedMerchant();
    const client = table.getDocumentClient();
    const send = client.send.bind(client) as (command: unknown) => Promise<unknown>;
    let isCrossed = false;
    vi.spyOn(client, "send").mockImplementation((async (command: unknown) => {
      if (command instanceof UpdateCommand && !isCrossed) {
        isCrossed = true;
        await connections.saveAlert(connectionId, "scan_overdue");
      }
      return send(command);
    }) as typeof client.send);

    await connections.saveAlert(connectionId, "needs_reconnect");

    expect(isCrossed).toBe(true);
    const { alerts } = (await connections.get(connectionId)) ?? {};
    expect(Object.keys(alerts ?? {}).toSorted()).toEqual(["needs_reconnect", "scan_overdue"]);
  });

  it("goes on with refunds and with other merchants when one must sign in again", async () => {
    const stuck = await seedMerchant();
    const other = await seedMerchant();
    const paymentId = await seedRefunding(stuck, "bkRefund");
    await stuck.request("bk1");
    await other.request("bk2");
    await patchConnection(stuck.connectionId, { status: "needs_reconnect" });
    const readsBefore = server.calcom.listCalls("read").length;

    await sweepAfter(2 * hour);
    await sweepAfter(5 * minute);

    expect(await stuck.getPayment(paymentId)).toMatchObject({ refund: "refunded" });
    expect(await stuck.getBooking("bk1")).toMatchObject({ state: "pending" });
    expect(await other.getBooking("bk2")).toMatchObject({ state: "closed_unpaid" });
    expect(server.calcom.listCalls("read").slice(readsBefore)).not.toContain("bk1");
    expect(listLogs("critical")).toEqual(["needs_reconnect"]);
    await sweepAfter(day);
    expect(listLogs("critical")).toEqual(["needs_reconnect", "needs_reconnect"]);
  });

  // The money of a cancelled booking is kept, and nobody knows.
  it("reports a paid booking that Cal.com does not return for an hour, once, and still sees its cancel", async () => {
    const { request, pay, getBooking } = await seedMerchant();
    await request("bk1");
    await pay("pay-1");
    server.calcom.failEvery("read", 404);

    await sweepAfter(day);
    for (const wait of [5, 10, 20]) await sweepAfter(wait * minute);
    expect(listLogs("critical")).toEqual([]);
    await sweepAfter(40 * minute);
    expect(listLogs("critical")).toEqual(["paid_booking_gone"]);
    await sweepAfter(day);
    expect(await getBooking("bk1")).toMatchObject({ state: "confirmed" });
    server.calcom.endOutages();
    server.calcom.setStatus("bk1", "cancelled");
    await sweepAfter(day);

    expect(await getBooking("bk1")).toMatchObject({ state: "cancelled_refunded" });
    expect(server.monei.get("pay-1").status).toBe("REFUNDED");
    expect(listLogs("critical")).toEqual(["paid_booking_gone"]);
  });

  // The booker cancelled in time, the webhook got lost, and one bad read drops their refund.
  it("refunds a cancel when Cal.com does not return the booking once at the read after its start", async () => {
    const { request, pay, getBooking } = await seedMerchant();
    await request("bk1", { start: "2027-02-03T12:00:00.000Z" });
    await pay("pay-1");
    server.calcom.setStatus("bk1", "cancelled");
    vi.setSystemTime(Date.UTC(2027, 1, 3, 12));
    server.calcom.failNext("read", 404);

    await sweepAfter(0);
    await sweepAfter(5 * minute);

    expect(await getBooking("bk1")).toMatchObject({ state: "cancelled_refunded" });
    expect(listLogs("critical")).toEqual([]);
  });

  // The outage is long enough to end the row, but the 404 after it says nothing before its hour is over.
  it.each([
    ["one 404", [404]],
    ["a 404 and one more failure", [404, 503]],
  ])("refunds a cancel that shows only after an outage of a week and %s", async (_case, answers) => {
    const { request, pay, getBooking } = await seedMerchant();
    await request("bk1", { start: "2027-02-03T12:00:00.000Z" });
    await pay("pay-1");
    server.calcom.setStatus("bk1", "cancelled");
    server.calcom.failEvery("read", 503);
    await sweepAfter(2 * day);
    await sweepAfter(7 * day);
    server.calcom.endOutages();
    for (const answer of answers) server.calcom.failNext("read", answer);

    await sweepAfter(3 * hour);
    await sweepAfter(20 * minute);
    await sweepAfter(hour);

    expect(await getBooking("bk1")).toMatchObject({ state: "cancelled_refunded" });
    expect(server.monei.get("pay-1").status).toBe("REFUNDED");
  });

  // An alarm each day for a merchant who tidies up old bookings.
  it.each([
    ["before the read after its start, with one alarm", 3 * hour, ["paid_booking_gone"]],
    ["after that read, with no alarm", 3 * hour + minute, []],
  ])("leaves a booking that was deleted in Cal.com %s", async (_case, deletedAfter, alerts) => {
    const { request, pay, getBooking } = await seedMerchant();
    await request("bk1", { start: "2027-02-01T12:00:00.000Z" });
    await pay("pay-1");
    if (deletedAfter > 3 * hour) await sweepAfter(3 * hour);
    server.calcom.remove("bk1");

    for (const wait of [181, 5, 10, 20, 40, 60]) await sweepAfter(wait * minute);
    await sweepAfter(day);

    const row = await getBooking("bk1");
    expect(row).toMatchObject({ state: "confirmed" });
    expect(row).not.toHaveProperty("checkPK");
    expect(row).not.toHaveProperty("duePK");
    expect(listLogs("critical")).toEqual(alerts);
  });

  // The booker cancelled in time and their refund is dropped, or a late cancel is paid back.
  it.each([
    ["refunds, with one alarm, a cancel in time", Date.UTC(2027, 1, 3, 12), "cancelled_refunded", "REFUNDED"],
    ["leaves to a person, with one alarm, a late cancel", Date.UTC(2027, 1, 3, 12, 1), "confirmed", "SUCCEEDED"],
  ])("%s that Cal.com does not show for an hour", async (_case, cancelledAt, state, status) => {
    const { request, pay, sendWebhook, getBooking } = await seedMerchant();
    await request("bk1", { start: "2027-02-04T12:00:00.000Z" });
    await pay("pay-1");
    vi.setSystemTime(cancelledAt);
    server.calcom.failEvery("read", 404);
    await sendWebhook("bk1", { isCancel: true });
    vi.setSystemTime(Date.UTC(2027, 1, 4, 12));

    for (const wait of [0, 5, 10, 20, 40]) await sweepAfter(wait * minute);

    expect(await getBooking("bk1")).toMatchObject({ state });
    expect(server.monei.get("pay-1").status).toBe(status);
    expect(listLogs("critical")).toEqual(["paid_booking_gone"]);
  });

  // A slot held for good, or money kept for a booking that nobody confirms.
  it.each<[string, (merchant: Merchant) => Promise<unknown>]>([
    [
      "Cal.com refuses to decline",
      async () => server.calcom.failEvery("decline", 403),
    ],
    ["whose payment never ends", async () => server.monei.change("pay-1", { status: "PENDING_PROCESSING" })],
    [
      "of a merchant who disconnected and took the MONEI key away",
      async ({ connectionId }) => {
        await patchConnection(connectionId, { disconnectedAt: Date.now() });
        server.monei.failEvery("read", 401);
      },
    ],
  ])("reports once an unpaid booking that %s, an hour after its deadline", async (_case, block) => {
    const merchant = await seedMerchant();
    await merchant.request("bk1");
    await block(merchant);

    await sweepAfter(2 * hour);
    for (const wait of [5, 10, 20]) await sweepAfter(wait * minute);
    expect(listLogs("critical")).toEqual([]);
    for (const wait of [40, 60, 60]) await sweepAfter(wait * minute);

    expect(listLogs("critical")).toEqual(["booking_not_ended"]);
    expect(await merchant.getBooking("bk1")).toMatchObject({ state: "pending" });
  });

  // A cancel inside the refund time that nobody sees. A second outage weeks later is a new problem.
  it("reports a confirmed booking whose reads fail for an hour, and again the next time", async () => {
    const { request, pay } = await seedMerchant();
    await request("bk1");
    await pay("pay-1");
    const failFor = async (waits: number[]) => {
      server.calcom.failEvery("read", 403);
      for (const wait of waits) await sweepAfter(wait * minute);
      server.calcom.endOutages();
      await sweepAfter(hour);
    };

    // 35 minutes are a short outage.
    await failFor([24 * 60, 5, 10, 20]);
    expect(listLogs("critical")).toEqual([]);
    await failFor([24 * 60, 5, 10, 20, 40, 60]);
    expect(listLogs("critical")).toEqual(["booking_not_checked"]);
    await failFor([24 * 60, 5, 10, 20, 40, 60]);

    expect(listLogs("critical")).toEqual(["booking_not_checked", "booking_not_checked"]);
  });

  // New bookings hold their slots with no link, and a cancel is not refunded.
  it.each<[string, () => Promise<Merchant>]>([
    ["an event type that is on", () => seedMerchant()],
    [
      "a confirmed booking only",
      async () => {
        const merchant = await seedMerchant();
        await merchant.request("bk1");
        await merchant.pay("pay-1");
        await merchant.setEventType({ status: "stopped" });
        return merchant;
      },
    ],
  ])("reports each day a connection that must sign in again and has %s", async (_case, seed) => {
    const { connectionId } = await seed();
    await patchConnection(connectionId, { status: "needs_reconnect" });

    for (const wait of [0, 5, 60]) await sweepAfter(wait * minute);
    expect(listLogs("critical")).toEqual(["needs_reconnect"]);
    await sweepAfter(day);

    expect(listLogs("critical")).toEqual(["needs_reconnect", "needs_reconnect"]);
  });

  it("reports a disconnected connection without access to Cal.com once, while it has a paid booking", async () => {
    const { connectionId, request, pay, setEventType } = await seedMerchant();
    await request("bk1");
    await pay("pay-1");
    await setEventType({ status: "stopped" });
    await patchConnection(connectionId, { status: "needs_reconnect", disconnectedAt: Date.now() });

    for (let count = 0; count < 3; count += 1) await sweepAfter(day);

    expect(listLogs("critical")).toEqual(["needs_reconnect"]);
  });

  it("raises no alarm for a merchant who left with nothing open", async () => {
    const { connectionId } = await seedMerchant({ status: "stopped" });
    await patchConnection(connectionId, { status: "needs_reconnect", disconnectedAt: Date.now() });

    for (let count = 0; count < 3; count += 1) await sweepAfter(day);

    expect(listLogs("critical")).toEqual([]);
  });

  // Lost webhooks are never found again.
  it("reports each day a connection whose scan was never complete for 3 hours", async () => {
    await seedMerchant({ enabledAt: Date.UTC(2027, 1, 1, 9) });
    server.calcom.failEvery("list", 403);

    for (let count = 0; count < 3; count += 1) await sweepAfter(hour);
    expect(listLogs("critical")).toEqual([]);
    for (let count = 0; count < 3; count += 1) await sweepAfter(hour);
    expect(listLogs("critical")).toEqual(["scan_overdue"]);
    await sweepAfter(day);

    expect(listLogs("critical")).toEqual(["scan_overdue", "scan_overdue"]);
  });

  // The slot of a paid booking is lost: the row must keep its work through the days without access.
  it("keeps a payment that comes while the merchant must sign in again, and confirms it after that", async () => {
    const { connectionId, calcomUserId, request, pay, getBooking } = await seedMerchant();
    await request("bk1");
    await patchConnection(connectionId, { status: "needs_reconnect" });

    await pay("pay-1");
    await sweepAfter(5 * minute);
    const waiting = await getBooking("bk1");
    expect(waiting).toMatchObject({ state: "paid" });
    expect(waiting).toHaveProperty("duePK");
    expect(server.calcom.listCalls("confirm")).toEqual([]);
    expect(listLogs("critical")).toEqual(["needs_reconnect"]);
    await seedSignIn(calcomUserId);
    await sweepAfter(hour);

    expect(await getBooking("bk1")).toMatchObject({ state: "confirmed" });
    expect(server.calcom.listCalls("confirm")).toEqual(["bk1"]);
    expect(server.monei.listCalls("refund")).toEqual([]);
  });

  it("reports a paid booking that is not confirmed for over an hour, once", async () => {
    const { request, pay } = await seedMerchant();
    await request("bk1");
    for (let count = 0; count < 8; count += 1) server.calcom.failNext("confirm", 503);
    await pay("pay-1");

    for (const wait of [5, 10, 20]) await sweepAfter(wait * minute);
    expect(listLogs("critical")).toEqual([]);
    for (const wait of [40, 60]) await sweepAfter(wait * minute);

    expect(listLogs("critical")).toEqual(["booking_not_confirmed"]);
  });

  // The second kind of alarm is swallowed by the first.
  it.each([
    ["", {}],
    [", also after a disconnect", { disconnectedAt: Date.UTC(2027, 1, 1, 9) }],
  ])("reports a refund that is not done after an hour, and again when it fails for good%s", async (_case, fields) => {
    const merchant = await seedMerchant();
    for (let count = 0; count < 5; count += 1) server.monei.failNext("refund", 503);
    const paymentId = await seedRefunding(merchant, "bk1");
    await patchConnection(merchant.connectionId, { status: "active", ...fields });

    for (const wait of [5, 10, 20, 40, 60]) await sweepAfter(wait * minute);
    expect(listLogs("critical")).toEqual(["refund_not_done"]);
    // The failures before do not count: a refusal can be about a refund that still runs.
    for (let count = 0; count < 3; count += 1) server.monei.failNext("refund", 422);
    await sweepAfter(hour);
    await sweepAfter(hour);
    expect(await merchant.getPayment(paymentId)).toMatchObject({ refund: "refunding" });
    await sweepAfter(hour);

    expect(await merchant.getPayment(paymentId)).toMatchObject({ refund: "refund_failed" });
    expect(listLogs("critical")).toEqual(["refund_not_done", "refund_failed"]);
  });
});

describe("a Lambda that stops right after the write of a state", () => {
  type Crash = { work: () => Promise<unknown>; isStored: () => Promise<boolean> };

  /** A booking that was paid and confirmed. */
  async function seedConfirmed() {
    const merchant = await seedMerchant();
    await merchant.request("bk1");
    await merchant.pay("pay-1");
    return merchant;
  }

  /** The run that comes when the work fails for an hour. */
  async function failForAnHour() {
    for (const wait of [5, 10, 20]) await sweepAfter(wait * minute);
    return () => sweepAfter(40 * minute);
  }

  // The row says that it is done, or that the alarm was raised, so no later run raises it: the money of a
  // booker is left, and nobody knows.
  it.each<[string, string, () => Promise<Crash>]>([
    [
      "refund_failed",
      "a refund is given up",
      async () => {
        const { sendWebhook, getPayment } = await seedConfirmed();
        server.calcom.setStatus("bk1", "rejected");
        for (let count = 0; count < 3; count += 1) server.monei.failNext("refund", 400);
        await sendWebhook("bk1", { isCancel: true });
        await sweepAfter(5 * minute);
        return {
          work: () => sweepAfter(10 * minute),
          isStored: async () => (await getPayment("pay-1"))?.refund === "refund_failed",
        };
      },
    ],
    [
      "refund_not_done",
      "a refund is stuck",
      async () => {
        const merchant = await seedMerchant();
        await seedRefunding(merchant, "bk1");
        server.monei.failEvery("refund", 503);
        return {
          work: await failForAnHour(),
          isStored: async () => (await merchant.getPayment("pay-1"))?.alerts?.refund_not_done !== undefined,
        };
      },
    ],
    [
      "payment_gone",
      "a payment has no work left",
      async () => {
        const { request, pay, getPayment } = await seedMerchant();
        await request("bk1");
        await sweepAfter(2 * hour);
        server.monei.failEvery("read", 404);
        await pay("pay-1");
        return { work: await failForAnHour(), isStored: async () => (await getPayment("pay-1"))?.duePK === undefined };
      },
    ],
    [
      "booking_not_checked",
      "a booking is stuck",
      async () => {
        const { sendWebhook, getBooking } = await seedConfirmed();
        server.calcom.failEvery("read", 403);
        await sendWebhook("bk1");
        return {
          work: await failForAnHour(),
          isStored: async () => (await getBooking("bk1"))?.alerts?.booking_not_checked !== undefined,
        };
      },
    ],
    [
      "paid_booking_gone",
      "a confirmed booking is gone",
      async () => {
        const { sendWebhook, getBooking } = await seedConfirmed();
        server.calcom.failEvery("read", 404);
        await sendWebhook("bk1");
        return {
          work: await failForAnHour(),
          isStored: async () => (await getBooking("bk1"))?.alerts?.paid_booking_gone !== undefined,
        };
      },
    ],
    [
      "paid_booking_gone",
      "a paid booking is gone",
      async () => {
        const { request, pay, getBooking } = await seedMerchant();
        await request("bk1");
        server.calcom.remove("bk1");
        await pay("pay-1");
        return {
          work: await failForAnHour(),
          isStored: async () => (await getBooking("bk1"))?.state === "cancelled_refunded",
        };
      },
    ],
    [
      "booker_pays_twice",
      "a kept payment stays behind",
      async () => {
        const { connectionId, sendWebhook, getBooking } = await seedConfirmed();
        vi.setSystemTime(Date.UTC(2027, 1, 28, 12));
        server.calcom.setStatus("bk1", "cancelled");
        await sendWebhook("bk1", { isCancel: true });
        server.monei.addAccount("pk_test_other", { accountId: "acct-other", livemode: false });
        const moneiKey = await ctx.secrets.encrypt("pk_test_other");
        await patchConnection(connectionId, { moneiKey, moneiAccountId: "acct-other" });
        server.calcom.reschedule("bk1", "bk2", { start: "2027-04-01T10:00:00.000Z" });
        return {
          work: () => sendWebhook("bk2"),
          isStored: async () => (await getBooking("bk1"))?.movedTo !== undefined,
        };
      },
    ],
    [
      "booker_may_pay_twice",
      "a chain starts after a lost walk",
      async () => {
        const { sendWebhook, getBooking } = await seedConfirmed();
        server.calcom.reschedule("bk1", "bk2");
        server.calcom.reschedule("bk2", "bk3");
        server.calcom.remove("bk2");
        vi.setSystemTime(Date.now() + hour);
        return { work: () => sendWebhook("bk3"), isStored: async () => (await getBooking("bk3")) !== undefined };
      },
    ],
    [
      "event_type_stuck",
      "a restore is stuck",
      async () => {
        const { connectionId, setEventType } = await seedMerchant();
        await setEventType({ status: "restoring", attempts: 4, failingSince: Date.now() - hour });
        return {
          work: () => ctx.eventTypeSetup.sweep({ connectionId, eventTypeId: 101 }, new Deadline(20_000)),
          isStored: async () => (await ctx.eventTypes.get(connectionId, 101))?.alerts?.event_type_stuck !== undefined,
        };
      },
    ],
    [
      "purge_overdue",
      "a purge waits too long",
      async () => {
        const { connectionId, request, setEventType, getConnection } = await seedMerchant();
        await request("bk1");
        server.monei.change("pay-1", { status: "PENDING_PROCESSING" });
        await setEventType({ status: "stopped" });
        await patchConnection(connectionId, { disconnectedAt: Date.now() });
        return {
          work: () => sweepAfter(90 * day),
          isStored: async () => (await getConnection())?.alerts?.purge_overdue !== undefined,
        };
      },
    ],
  ])("has raised %s when %s", async (alert, _case, seed) => {
    const { work, isStored } = await seed();
    expect(listLogs("critical")).toEqual([]);

    await stopAfterWrite(work, isStored);

    expect(listLogs("critical")).toEqual([alert]);
  });
});

describe("two workers on one chain", () => {
  // The booker pays B while the row says A: a paid booking is declined.
  it("keeps the payment of the second worker when the first one stalls past its lock", async () => {
    const { add, sendWebhook, pay, getBooking, getPayment } = await seedMerchant();
    add("bk1");
    let isStalled = false;
    server.monei.interruptWith(async (step) => {
      if (step !== "create" || isStalled) return;
      isStalled = true;
      vi.setSystemTime(Date.now() + 31_000);
      await sendWebhook("bk1");
    });

    await sendWebhook("bk1");

    const { paymentId } = (await getBooking("bk1")) ?? {};
    expect(server.monei.listCalls("link")).toEqual([paymentId]);
    const [first, second] = ["pay-1", "pay-2"].map((id) => server.monei.get(id));
    const orphan = paymentId === first?.id ? second : first;
    expect(orphan?.status).toBe("CANCELED");
    expect(await getPayment(orphan?.id ?? "")).toBeUndefined();
    await pay(paymentId ?? "");
    expect(await getBooking("bk1")).toMatchObject({ state: "confirmed" });
  });

  it("does not start a refund again that ended while the first worker stalled", async () => {
    const { connectionId, request, getPayment } = await seedMerchant();
    await request("bk1");
    await sweepAfter(2 * hour);
    server.monei.change("pay-1", { status: "SUCCEEDED" });
    for (let count = 0; count < 3; count += 1) server.monei.failNext("refund", 400);
    let isStalled = false;
    server.monei.interruptWith(async (step) => {
      if (step !== "read" || isStalled) return;
      isStalled = true;
      vi.setSystemTime(Date.now() + 31_000);
      // The third refusal ends it.
      for (let count = 0; count < 3; count += 1) {
        await ctx.bookingPayments.runPayment(connectionId, "pay-1", new Deadline(20_000));
      }
    });

    await ctx.bookingPayments.runPayment(connectionId, "pay-1", new Deadline(20_000));

    expect(await getPayment("pay-1")).toMatchObject({ refund: "refund_failed" });
    expect(server.monei.listCalls("refund")).toHaveLength(3);
  });

  // The next worker would start while the first one still sends.
  it("ends a mail call that hangs before the lock does", async () => {
    const { add, sendWebhook, getBooking } = await seedMerchant();
    add("bk1");
    server.monei.delayNext("link", 3_000);
    const startedAt = performance.now();

    await sendWebhook("bk1", { budgetMs: 2_500 });

    expect(performance.now() - startedAt).toBeLessThan(2_500);
    expect((await getBooking("bk1"))?.linkSentAt).toBeUndefined();
    await sweepAfter(5 * minute);
    expect(server.monei.listCalls("link")).toEqual(["pay-1", "pay-1"]);
    expect(server.monei.listCalls("create")).toEqual(["pay-1"]);
  });
});

describe("the scan for lost bookings", () => {
  it("finds a booking on the second page, and reads the pages again when one failed", async () => {
    const { add, getBooking, getConnection } = await seedMerchant({ enabledAt: Date.UTC(2027, 1, 1, 9) });
    server.calcom.settings.pageSize = 1;
    add("bk1");
    add("bk2", { attendees: [{ email: "eva@example.com", timeZone: "Europe/Madrid", language: "en" }] });
    server.calcom.interruptWith((step, cursor) => {
      if (step === "list" && cursor === "1") server.calcom.failNext("list", 503);
    });

    await sweepAfter(0);
    await sweepAfter(5 * minute);
    // A page that never works must not keep the bookings before it from their link.
    expect((await getBooking("bk1"))?.linkSentAt).toBe(Date.UTC(2027, 1, 1, 9, 5));
    expect((await getConnection())?.lastScanAt).toBeUndefined();
    expect(await getBooking("bk2")).toBeUndefined();
    server.calcom.interruptWith(undefined);
    await sweepAfter(5 * minute);

    expect((await getConnection())?.lastScanAt).toBe(Date.UTC(2027, 1, 1, 9, 10));
    expect(await getBooking("bk2")).toMatchObject({ state: "pending", linkSentAt: Date.UTC(2027, 1, 1, 9, 10) });
    expect(listLogs("critical")).toEqual([]);
  });

  // The bookings after it would wait with a held slot and no link, scan after scan.
  it.each<[string, () => void]>([
    ["cannot be parsed", () => server.calcom.setStatus("bk1", "pending", { start: "soon" })],
    [
      "has an earlier one that Cal.com does not answer for",
      () => {
        server.calcom.setStatus("bk1", "pending", { rescheduledFromUid: "bk0" });
        server.calcom.interruptWith((step, uid) => {
          if (step === "read" && uid === "bk0") server.calcom.failNext("read", 503);
        });
      },
    ],
  ])("claims the bookings after one that %s, and scans the same time again", async (_case, spoil) => {
    const { add, getBooking, getConnection } = await seedMerchant();
    add("bk1");
    spoil();
    add("bk2", { attendees: [{ email: "eva@example.com", timeZone: "Europe/Madrid", language: "en" }] });

    await sweepAfter(0);

    expect(await getBooking("bk1")).toBeUndefined();
    expect((await getBooking("bk2"))?.linkSentAt).toBeDefined();
    expect((await getConnection())?.lastScanAt).toBeUndefined();
  });

  // The page shows the new price, and the mail asks for the old one.
  it("gives a booking the price of now when the merchant changes it while the list is read", async () => {
    const { connectionId, add, getBooking } = await seedMerchant();
    server.calcom.interruptWith(async (step) => {
      if (step !== "list") return;
      await patchRow(connectionId, "ET#101", { amount: 6000 });
      add("bk1");
    });

    await sweepAfter(0);

    expect(await getBooking("bk1")).toMatchObject({ amount: 6000 });
  });

  // The type is still on, as a held lock kept it from the disconnect. The merchant answers this booking by hand.
  it("leaves a booking alone that came after a disconnect while the list is read", async () => {
    const { connectionId, add, getBooking } = await seedMerchant();
    add("bkOurs");
    server.calcom.interruptWith(async (step) => {
      if (step !== "list") return;
      await server.connections.disconnect(connectionId);
      vi.setSystemTime(Date.now() + minute);
      add("bkMerchant");
    });

    await sweepAfter(minute);

    expect(await getBooking("bkOurs")).toMatchObject({ state: "pending" });
    expect(await getBooking("bkMerchant")).toBeUndefined();
  });

  // 288 list calls a day for each merchant, or a gap between two scans.
  it("scans every 15 minutes from one hour before the last scan", async () => {
    await seedMerchant();

    for (const wait of [0, 5, 5, 5, 5]) await sweepAfter(wait * minute);

    expect(server.calcom.getBodies("list")).toMatchObject([
      { status: "unconfirmed", eventTypeIds: "101", afterCreatedAt: "2027-01-31T09:00:00.000Z" },
      { status: "unconfirmed", eventTypeIds: "101", afterCreatedAt: "2027-02-01T08:00:00.000Z" },
    ]);
  });
});

describe("the MONEI key and the purge against new work", () => {
  // A refund owed to the old account after a key change.
  it("keeps the key when a callback comes between the check for open rows and the write", async () => {
    const { connectionId, request, sendCallback, holdChain, getConnection } = await seedMerchant();
    await request("bk1");
    server.calcom.setStatus("bk1", "cancelled");
    await sweepAfter(2 * hour);
    await sweepAfter(2 * hour);
    const open = await connections.readOpenRows(connectionId);
    expect(open?.hasOpenRows).toBe(false);

    await holdChain("bk1", () => sendCallback("pay-1"));
    const written = await connections.setMoneiKey(connectionId, open?.connection.keySeq ?? NaN, {
      moneiKey: "other",
      moneiAccountId: "acct-other",
      mode: "test",
    });

    expect(written).toBe("unchanged");
    expect((await getConnection())?.moneiAccountId).not.toBe("acct-other");
  });

  it("keeps the key when a callback comes while the open rows are read", async () => {
    const { connectionId, request, sendCallback, holdChain } = await seedMerchant();
    await request("bk1");
    server.calcom.setStatus("bk1", "cancelled");
    await sweepAfter(2 * hour);
    await sweepAfter(2 * hour);
    const client = table.getDocumentClient();
    const send = client.send.bind(client) as (command: unknown) => Promise<unknown>;
    let isMarked = false;
    vi.spyOn(client, "send").mockImplementation((async (command: unknown) => {
      const answer = await send(command);
      if (command instanceof QueryCommand && !isMarked) {
        isMarked = true;
        // The page that was read shows none of it.
        await holdChain("bk1", () => sendCallback("pay-1"));
      }
      return answer;
    }) as typeof client.send);

    const open = await connections.readOpenRows(connectionId);

    expect(isMarked).toBe(true);
    const key = { moneiKey: "other", moneiAccountId: "acct-other", mode: "test" } as const;
    expect(await connections.setMoneiKey(connectionId, open?.connection.keySeq ?? NaN, key)).toBe("unchanged");
  });

  // MONEI repeats a callback only when we do not answer 200.
  it("throws on a callback while the connection is being purged", async () => {
    const { connectionId, request, sendCallback, getPayment } = await seedMerchant();
    await request("bk1");
    await patchConnection(connectionId, { purgingAt: Date.now() });

    await expect(sendCallback("pay-1")).rejects.toThrow("The connection is gone, disconnected or being purged");

    expect(await getPayment("pay-1")).toMatchObject({ markSeq: 0 });
  });
});

describe("the purge", () => {
  const disconnected = { disconnectedAt: Date.UTC(2027, 1, 1, 9) };

  async function listRows(connectionId: string) {
    const { Items = [] } = await table.getDocumentClient().send(
      new QueryCommand({
        TableName: table.getName(),
        KeyConditionExpression: "PK = :pk",
        ExpressionAttributeValues: { ":pk": `CONN#${connectionId}` },
        ConsistentRead: true,
      }),
    );
    return Items.map(({ SK }) => String(SK));
  }

  async function readUser(calcomUserId: number) {
    const { Item } = await table
      .getDocumentClient()
      .send(new GetCommand({ TableName: table.getName(), Key: { PK: `CALUSER#${calcomUserId}`, SK: "CONN" } }));
    return Item;
  }

  /** A disconnected merchant without an event type, with one cancelled and one past booking. */
  async function seedClosed({ pastCount = 1 } = {}) {
    const merchant = await seedMerchant({ status: "stopped" });
    const { connectionId } = merchant;
    const fields = { chainId: "x", eventTypeId: 101, start: 1, title: "t", amount: 1, currency: "EUR", paymentMethods: [], deadlineAt: 1 };
    const past = Array.from({ length: pastCount }, (_, index) => [`bkPast${index || ""}`, "confirmed"]);
    for (const [uid, state] of [...past, ["bkOld", "cancelled_refunded"]]) {
      await ctx.bookings.create(connectionId, uid, fields);
      await table.getDocumentClient().send(
        new UpdateCommand({
          TableName: table.getName(),
          Key: { PK: `CONN#${connectionId}`, SK: `BK#${uid}` },
          UpdateExpression: "SET #state = :state REMOVE duePK, dueSK",
          ExpressionAttributeNames: { "#state": "state" },
          ExpressionAttributeValues: { ":state": state },
        }),
      );
    }
    await patchConnection(connectionId, disconnected);
    return merchant;
  }

  it("deletes a connection with all its rows 30 days after the disconnect, and not before", async () => {
    const { connectionId, calcomUserId } = await seedClosed();

    await sweepAfter(30 * day - minute);
    expect(await listRows(connectionId)).toHaveLength(4);
    await sweepAfter(minute);

    expect(await listRows(connectionId)).toEqual([]);
    expect(await readUser(calcomUserId)).toBeUndefined();
  });

  // The rows of the merchant stay for good, with no connection that a later purge could find them by.
  it("deletes more rows than one batch takes, also the ones that DynamoDB gives back", async () => {
    const { connectionId } = await seedClosed({ pastCount: 30 });
    const client = table.getDocumentClient();
    const send = client.send.bind(client) as (command: unknown) => Promise<unknown>;
    let isGivenBack = false;
    vi.spyOn(client, "send").mockImplementation((async (command: unknown) => {
      if (!(command instanceof BatchWriteCommand) || isGivenBack) return send(command);
      isGivenBack = true;
      const [[tableName, requests = []] = []] = Object.entries(command.input.RequestItems ?? {});
      if (tableName === undefined) throw new Error("A batch without a table");
      await send(new BatchWriteCommand({ RequestItems: { [tableName]: requests.slice(1) } }));
      return { UnprocessedItems: { [tableName]: requests.slice(0, 1) } };
    }) as typeof client.send);

    await sweepAfter(30 * day);

    expect(isGivenBack).toBe(true);
    expect(await listRows(connectionId)).toEqual([]);
  });

  // A key deleted before the refund it owes, or a type that holds bookings which nobody can answer.
  it.each<[string, (merchant: Merchant) => Promise<unknown>]>([
    [
      "a refund that is open",
      async ({ connectionId }) => {
        const fields = { uid: "bkPast", chainId: "x", moneiAccountId: "acct-other", mode: "test" } as const;
        await connections.commitWork(connectionId, [ctx.payments.buildCreate(connectionId, "pay-9", fields)]);
        await connections.commitWork(connectionId, [ctx.payments.buildRefundStart(connectionId, "pay-9")]);
      },
    ],
    [
      "an event type that is still being restored",
      ({ connectionId }) => patchRow(connectionId, "ET#101", { status: "restoring" }),
    ],
    ["an event type that is still on", ({ connectionId }) => patchRow(connectionId, "ET#101", { status: "ok" })],
  ])("keeps a connection with %s", async (_case, seed) => {
    const merchant = await seedClosed();
    await seed(merchant);

    await sweepAfter(30 * day);

    const connection = await merchant.getConnection();
    expect(connection).toMatchObject({ connectionId: merchant.connectionId });
    expect(connection?.purgingAt).toBeUndefined();
  });

  const unreadable: [string, (merchant: Merchant) => Promise<unknown>][] = [
    [
      "the merchant took our access away",
      ({ connectionId }) => patchConnection(connectionId, { status: "needs_reconnect", ...disconnected }),
    ],
    [
      "Cal.com refuses each read",
      async ({ connectionId }) => {
        await patchConnection(connectionId, disconnected);
        server.calcom.failEvery("read", 403);
      },
    ],
  ];

  // The keys and the rows of a merchant who left stay for good. The bookings start on 2027-03-01 10:00 UTC.
  it.each<(typeof unreadable)[number]>([
    ...unreadable,
    [
      "Cal.com does not return one once and then refuses each read",
      async ({ connectionId }) => {
        await patchConnection(connectionId, disconnected);
        server.calcom.failNext("read", 404);
        server.calcom.failEvery("read", 403);
      },
    ],
  ])("ends the bookings that it cannot read a week after their start, when %s", async (_case, block) => {
    const merchant = await seedMerchant();
    await merchant.request("bkPaid");
    await merchant.pay("pay-1");
    await merchant.request("bkUnpaid");
    await merchant.request("bkAccepted");
    await patchRow(merchant.connectionId, "BK#bkAccepted", { state: "confirmed_unpaid" });
    server.monei.change("pay-3", { status: "EXPIRED" });
    await merchant.setEventType({ status: "stopped" });
    await block(merchant);

    await sweepAfter(35 * day);
    expect(await merchant.getBooking("bkPaid")).toHaveProperty("duePK");
    expect(await merchant.getBooking("bkUnpaid")).toMatchObject({ state: "pending" });
    await sweepAfter(hour + minute);

    expect(await merchant.getBooking("bkPaid")).not.toHaveProperty("duePK");
    expect(await merchant.getBooking("bkUnpaid")).toMatchObject({ state: "closed_unpaid" });
    expect(server.monei.get("pay-2").status).toBe("CANCELED");
    // Each payment that nobody paid gets its last read before the purge.
    expect(await merchant.getPayment("pay-3")).toHaveProperty("checkPK");
    await sweepAfter(hour);
    await sweepAfter(5 * minute);
    expect(await listRows(merchant.connectionId)).toEqual([]);
  });

  // The booker paid, was never confirmed, and nobody is left to pay them back.
  it.each(unreadable)("keeps a connection with a paid booking that we could not confirm, when %s", async (_case, block) => {
    const merchant = await seedMerchant();
    await merchant.request("bk1");
    await merchant.setEventType({ status: "stopped" });
    await block(merchant);
    await merchant.pay("pay-1");

    await sweepAfter(36 * day);

    const row = await merchant.getBooking("bk1");
    expect(row).toMatchObject({ state: "paid" });
    expect(row).toHaveProperty("duePK");
    expect(await merchant.getConnection()).toBeDefined();
  });

  // The booker cancelled in time while we had no access, and their refund is dropped with the row.
  it.each(unreadable)("keeps a connection with a cancel that we could not read, when %s", async (_case, block) => {
    const merchant = await seedMerchant();
    await merchant.request("bk1");
    await merchant.pay("pay-1");
    await sweepAfter(minute);
    expect(await merchant.getBooking("bk1")).toMatchObject({ state: "confirmed" });
    await merchant.setEventType({ status: "stopped" });
    await block(merchant);
    await patchRow(merchant.connectionId, "BK#bk1", { webhookAt: Date.now() });

    await sweepAfter(36 * day);
    await sweepAfter(hour + minute);

    expect(await merchant.getBooking("bk1")).toHaveProperty("duePK");
    expect(await merchant.getConnection()).toBeDefined();
  });

  // One bad answer to a late webhook ends the work on an old booking.
  it("does not end an old booking at the first read that fails", async () => {
    const merchant = await seedMerchant();
    await merchant.request("bk1");
    await patchConnection(merchant.connectionId, disconnected);
    vi.setSystemTime(Date.now() + 40 * day);
    server.calcom.failNext("read", 503);

    await sweepAfter(minute);
    expect(await merchant.getBooking("bk1")).toMatchObject({ state: "pending", attempts: 1 });
  });

  it("reports once a connection that still has open work after 90 days", async () => {
    const { connectionId, request, setEventType, getConnection } = await seedMerchant();
    await request("bk1");
    server.monei.change("pay-1", { status: "PENDING_PROCESSING" });
    await setEventType({ status: "stopped" });
    await patchConnection(connectionId, disconnected);

    await sweepAfter(90 * day - minute);
    expect(listLogs("critical")).toEqual([]);
    await sweepAfter(minute);
    await sweepAfter(5 * minute);

    expect(listLogs("critical")).toEqual(["purge_overdue"]);
    expect(await getConnection()).toBeDefined();
  });

  // A reused connection is deleted under the merchant, or one broken connection stops the others.
  it("finishes a purge that stopped half way, and a sign-in meanwhile changes nothing", async () => {
    const { connectionId, calcomUserId } = await seedClosed();
    const other = await seedMerchant();
    await other.request("bk1");
    const client = table.getDocumentClient();
    const send = client.send.bind(client) as (command: unknown) => Promise<unknown>;
    const dead = vi.spyOn(client, "send").mockImplementation((async (command: { constructor: { name: string } }) => {
      if (command.constructor.name === "BatchWriteCommand") throw new Error("The process is gone");
      return send(command);
    }) as unknown as typeof client.send);
    await sweepAfter(30 * day);
    dead.mockRestore();
    expect(listLogs("critical")).toEqual(["sweep_connection_failed"]);
    expect(await other.getBooking("bk1")).toMatchObject({ state: "closed_unpaid" });
    await expect(seedSignIn(calcomUserId)).rejects.toThrow("The seeded connection is being purged");

    await sweepAfter(5 * minute);

    expect(await listRows(connectionId)).toEqual([]);
    expect(await readUser(calcomUserId)).toBeUndefined();
    expect((await seedSignIn(calcomUserId)).connectionId).not.toBe(connectionId);
  });

  // A refund that is owed is lost, or the merchant who came back loses the connection and its bookings.
  it.each<[string, (merchant: Merchant) => Promise<unknown>]>([
    ["work", ({ connectionId }) => ctx.bookings.markDue(connectionId, "bkPast")],
    ["a sign-in", ({ calcomUserId }) => seedSignIn(calcomUserId)],
  ])("does not purge a connection that got %s after the check for open rows", async (_case, change) => {
    const merchant = await seedClosed();
    const { connectionId } = merchant;
    const open = await connections.readOpenRows(connectionId);
    await change(merchant);

    const started = await connections.startPurge({
      connectionId,
      disconnectedAt: disconnected.disconnectedAt,
      keySeq: open?.connection.keySeq ?? NaN,
    });

    expect(started).toBe("unchanged");
  });
});
