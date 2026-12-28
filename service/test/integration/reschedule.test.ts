import { GetCommand, PutCommand, TransactWriteCommand } from "@aws-sdk/lib-dynamodb";
import { describe, expect, it, vi } from "vitest";
import { hour, minute, useBookings } from "./bookingServer.ts";

const day = 24 * hour;
const server = useBookings();
const { table, patchConnection, seedMerchant, sweepAfter, stopAfterWrite, listLogs } = server;

type Merchant = Awaited<ReturnType<typeof seedMerchant>>;

/** bk1 is confirmed and paid with pay-1. Its refund rule ends on 2027-02-28 10:00 UTC, 24 h before the start. */
async function seedConfirmed(changes: Parameters<typeof seedMerchant>[0] = {}) {
  const merchant = await seedMerchant(changes);
  await merchant.request("bk1");
  await merchant.pay("pay-1");
  return merchant;
}

/** bk1 was cancelled after its refund time, as by the host's "Request reschedule", and its money is kept. */
async function seedKept() {
  const merchant = await seedConfirmed();
  vi.setSystemTime(Date.UTC(2027, 1, 28, 12));
  await cancel(merchant, "bk1");
  expect(await merchant.getBooking("bk1")).toMatchObject({ state: "cancelled_kept" });
  return merchant;
}

async function cancel({ sendWebhook }: Merchant, uid: string) {
  server.calcom.setStatus(uid, "cancelled");
  await sendWebhook(uid, { isCancel: true });
}

/** Runs `act` once, just before the first command that `matches`. */
function interruptTable(matches: (command: unknown) => boolean, act: () => Promise<unknown>) {
  const client = table.getDocumentClient();
  const send = client.send.bind(client) as (command: unknown) => Promise<unknown>;
  const interrupt = { isDone: false };
  vi.spyOn(client, "send").mockImplementation((async (command: unknown) => {
    if (!interrupt.isDone && matches(command)) {
      interrupt.isDone = true;
      await act();
    }
    return send(command);
  }) as typeof client.send);
  return interrupt;
}

function takesLock(command: unknown) {
  return command instanceof PutCommand && String(command.input.Item?.PK).startsWith("LOCK#");
}

/** The booker paid and got one mail, once for the whole chain. */
function expectOneCharge() {
  expect(server.monei.listCalls("create")).toEqual(["pay-1"]);
  expect(server.monei.listCalls("link")).toEqual(["pay-1"]);
  expect(server.monei.listCalls("refund")).toEqual([]);
  expect(server.monei.get("pay-1").status).toBe("SUCCEEDED");
}

describe("rows 8 and 10: a paid booking is rescheduled", () => {
  // The booker is charged twice, or refunded and still booked.
  it.each<[string, (merchant: Merchant) => Promise<void>]>([
    ["the webhook of the new booking", ({ sendWebhook }) => sendWebhook("bk2")],
    ["the scan, when the webhook got lost", () => sweepAfter(20 * minute)],
    ["the daily read of the old booking", () => sweepAfter(day)],
  ])("confirms the new booking with the same payment, found by %s", async (_case, find) => {
    const merchant = await seedConfirmed();
    server.calcom.reschedule("bk1", "bk2", { start: "2027-03-08T10:00:00.000Z" });

    await find(merchant);

    expect(await merchant.getBooking("bk1")).toMatchObject({ state: "moved", movedTo: "bk2" });
    expect(await merchant.getBooking("bk2")).toMatchObject({
      state: "confirmed",
      chainId: "bk1",
      paymentId: "pay-1",
      start: Date.UTC(2027, 2, 8, 10),
    });
    expect(await merchant.getPayment("pay-1")).toMatchObject({ uid: "bk2" });
    expect(server.calcom.listCalls("confirm")).toEqual(["bk1", "bk2"]);
    expectOneCharge();
  });

  // A moved booking without a row never gets its refund.
  it.each<[string, (merchant: Merchant) => Promise<void>]>([
    [
      "by the booker, before our confirm of the old booking worked",
      async ({ request, pay, sendWebhook }) => {
        await request("bk1");
        server.calcom.failNext("confirm", 503);
        await pay("pay-1");
        server.calcom.reschedule("bk1", "bk2");
        await sendWebhook("bk2");
      },
    ],
    [
      "by the booker, between our confirm and the read after it",
      async ({ request, pay }) => {
        await request("bk1");
        server.calcom.interruptWith((step) => {
          if (step !== "read" || server.calcom.listCalls("confirm").length === 0) return;
          server.calcom.interruptWith(undefined);
          server.calcom.reschedule("bk1", "bk2");
        });
        await pay("pay-1");
      },
    ],
    [
      "by the host",
      async ({ request, pay, sendWebhook }) => {
        await request("bk1");
        await pay("pay-1");
        server.calcom.reschedule("bk1", "bk2", { by: "host" });
        await sendWebhook("bk2");
      },
    ],
    [
      "by the host, and the webhook got lost",
      async ({ request, pay }) => {
        await request("bk1");
        await pay("pay-1");
        server.calcom.reschedule("bk1", "bk2", { by: "host" });
        await sweepAfter(day);
      },
    ],
  ])("moves the payment, and refunds it after a cancel in time, when the booking is moved %s", async (_case, move) => {
    const merchant = await seedMerchant();

    await move(merchant);

    expect(await merchant.getBooking("bk2")).toMatchObject({ state: "confirmed", paymentId: "pay-1" });
    expectOneCharge();
    await cancel(merchant, "bk2");
    expect(await merchant.getBooking("bk2")).toMatchObject({ state: "cancelled_refunded" });
    expect(server.monei.get("pay-1").status).toBe("REFUNDED");
    expect(listLogs("critical")).toEqual([]);
  });

  // A second chain, and a second charge.
  it("follows two reschedules at once to one chain", async () => {
    const { sendWebhook, getBooking } = await seedConfirmed();
    server.calcom.reschedule("bk1", "bk2");
    server.calcom.reschedule("bk2", "bk3");

    await sendWebhook("bk3");

    expect(await getBooking("bk2")).toMatchObject({ state: "moved", movedTo: "bk3" });
    expect(await getBooking("bk3")).toMatchObject({ state: "confirmed", chainId: "bk1", paymentId: "pay-1" });
    expect(server.calcom.listCalls("confirm")).toEqual(["bk1", "bk3"]);
    expectOneCharge();
  });

  // The new booking is confirmed while its money goes back.
  it("does not refund a payment that moved while the refund of the old booking stalled", async () => {
    const { sendWebhook, getBooking, getPayment } = await seedConfirmed();
    server.calcom.setStatus("bk1", "cancelled");
    const readsBefore = server.calcom.listCalls("read").length;
    const stalled = interruptTable(
      (command) => command instanceof TransactWriteCommand && server.calcom.listCalls("read").length > readsBefore,
      async () => {
        vi.setSystemTime(Date.now() + 31_000);
        server.calcom.reschedule("bk1", "bk2");
        await sendWebhook("bk2");
      },
    );

    await sendWebhook("bk1", { isCancel: true });
    await sweepAfter(5 * minute);

    expect(stalled.isDone).toBe(true);
    expect(await getBooking("bk1")).toMatchObject({ state: "moved" });
    expect(await getBooking("bk2")).toMatchObject({ state: "confirmed", paymentId: "pay-1" });
    expect(await getPayment("pay-1")).not.toHaveProperty("refund");
    expectOneCharge();
  });

  // The worker knows only the old booking, which looks replaced by one with a row of its own.
  it("does not refund a payment that moved while a second webhook waited for the lock", async () => {
    const { sendWebhook, getBooking } = await seedConfirmed();
    server.calcom.reschedule("bk1", "bk2");
    const raced = interruptTable(takesLock, () => sendWebhook("bk2"));

    await sendWebhook("bk2");

    expect(raced.isDone).toBe(true);
    expect(await getBooking("bk1")).toMatchObject({ state: "moved" });
    expect(await getBooking("bk2")).toMatchObject({ state: "confirmed" });
    expectOneCharge();
  });

  // The booker cancelled in time, and Cal.com moves its own cancel time past the refund cutoff later.
  it("keeps the arrival of a cancel webhook when another worker makes the row at that moment", async () => {
    const { sendWebhook, getBooking } = await seedConfirmed();
    server.calcom.reschedule("bk1", "bk2");
    const raced = interruptTable(
      (command) => command instanceof GetCommand && command.input.Key?.SK === "BK#bk2",
      async () => {
        await sendWebhook("bk2");
        server.calcom.failNext("read", 503);
      },
    );
    await sendWebhook("bk2", { isCancel: true });
    expect(raced.isDone).toBe(true);
    server.calcom.setStatus("bk2", "cancelled", { updatedAt: "2027-02-28T12:00:00.000Z" });
    vi.setSystemTime(Date.UTC(2027, 1, 28, 12));

    for (const wait of [0, 5]) await sweepAfter(wait * minute);

    expect(await getBooking("bk2")).toMatchObject({ state: "cancelled_refunded" });
    expect(server.monei.get("pay-1").status).toBe("REFUNDED");
  });

  // A paid booking left unconfirmed with nobody told.
  it("tries a failed confirm of the new booking again, and reports it once after an hour", async () => {
    const { sendWebhook, getBooking } = await seedConfirmed();
    server.calcom.reschedule("bk1", "bk2");
    for (let count = 0; count < 6; count += 1) server.calcom.failNext("confirm", 503);

    await sendWebhook("bk2");
    for (const wait of [5, 10, 20]) await sweepAfter(wait * minute);
    expect(listLogs("critical")).toEqual([]);
    for (const wait of [40, 60]) await sweepAfter(wait * minute);
    expect(listLogs("critical")).toEqual(["booking_not_confirmed"]);
    expect(server.calcom.getBodies("confirm")).toHaveLength(7);
    await sweepAfter(hour);

    expect(server.calcom.listCalls("confirm")).toHaveLength(8);
    expect(await getBooking("bk2")).toMatchObject({ state: "confirmed" });
    expect(await getBooking("bk2")).not.toHaveProperty("duePK");
    expect(listLogs("critical")).toEqual(["booking_not_confirmed"]);
  });
});

describe("rows 13 and 14: the refund rule after a move", () => {
  // The booker escapes the 24 h rule with a reschedule to next month.
  it.each<[string, (merchant: Merchant) => Promise<void>, string[]]>([
    ["before we confirmed it", (merchant) => cancel(merchant, "bk2"), []],
    [
      "between our confirm and the read after it",
      async ({ sendWebhook }) => {
        server.calcom.interruptWith((step) => {
          const isReadBack = step === "read" && server.calcom.listCalls("confirm").includes("bk2");
          if (isReadBack) server.calcom.setStatus("bk2", "cancelled");
        });
        await sendWebhook("bk2");
      },
      ["confirmed_booking_cancelled"],
    ],
    [
      "after we confirmed it",
      async (merchant) => {
        await merchant.sendWebhook("bk2");
        await cancel(merchant, "bk2");
      },
      [],
    ],
  ])("keeps the money of a booking moved an hour before its start and cancelled %s", async (_case, end, alerts) => {
    const merchant = await seedConfirmed();
    vi.setSystemTime(Date.UTC(2027, 2, 1, 9));
    server.calcom.reschedule("bk1", "bk2", { start: "2027-04-01T10:00:00.000Z" });

    await end(merchant);

    expect(await merchant.getBooking("bk2")).toMatchObject({ state: "cancelled_kept" });
    expect(listLogs("critical")).toEqual(alerts);
    expectOneCharge();
  });

  // The host's "Request reschedule" cancels the old booking, and its time would refund a late cancel of the new one.
  it("does not date a cancel of the new booking by an unseen cancel of the old one", async () => {
    const merchant = await seedConfirmed();
    vi.setSystemTime(Date.UTC(2027, 1, 28, 9, 50));
    await merchant.sendWebhook("bk1", { isCancel: true });
    server.calcom.reschedule("bk1", "bk2", { start: "2027-04-01T10:00:00.000Z" });
    await merchant.sendWebhook("bk2");
    vi.setSystemTime(Date.UTC(2027, 1, 28, 10, 30));

    await cancel(merchant, "bk2");

    expect(await merchant.getBooking("bk2")).toMatchObject({ state: "cancelled_kept" });
    expectOneCharge();
  });

  // A refund rule that starts again when the host moves the booking would refund a cancel after the first cutoff.
  it("keeps the first cutoff when the host moved the booking to a later day", async () => {
    const merchant = await seedConfirmed();
    server.calcom.reschedule("bk1", "bk2", { by: "host", start: "2027-04-01T10:00:00.000Z" });
    await merchant.sendWebhook("bk2");
    expect(await merchant.getBooking("bk2")).toMatchObject({
      state: "confirmed",
      paymentId: "pay-1",
      start: Date.UTC(2027, 3, 1, 10),
      refundCutoffAt: Date.UTC(2027, 1, 28, 10),
    });
    vi.setSystemTime(Date.UTC(2027, 2, 15, 10));

    await cancel(merchant, "bk2");

    expect(await merchant.getBooking("bk2")).toMatchObject({ state: "cancelled_kept" });
    expect(listLogs("critical")).toEqual([]);
    expectOneCharge();
  });

  // The old, far cutoff would refund a cancel in the last hour.
  it("uses the cutoff of the new start when the booking moved to an earlier day", async () => {
    const merchant = await seedConfirmed();
    server.calcom.reschedule("bk1", "bk2", { start: "2027-02-03T10:00:00.000Z" });
    await merchant.sendWebhook("bk2");
    vi.setSystemTime(Date.UTC(2027, 1, 3, 9));

    await cancel(merchant, "bk2");

    expect(await merchant.getBooking("bk2")).toMatchObject({ state: "cancelled_kept" });
    expectOneCharge();
  });
});

describe("row 4: an unpaid booking is rescheduled", () => {
  /** bk1 waits for pay-1 until 11:00 UTC, and moves to bk2 at 10:59. */
  async function seedMoved(fields: { start?: string } = {}) {
    const merchant = await seedMerchant();
    await merchant.request("bk1");
    vi.setSystemTime(Date.UTC(2027, 1, 1, 10, 59));
    server.calcom.reschedule("bk1", "bk2", fields);
    await merchant.sendWebhook("bk2");
    return merchant;
  }

  // A dead link in the booker's inbox.
  it("confirms the new booking when the booker pays through the first mail", async () => {
    const { pay, visitReturn, getBooking } = await seedMoved();
    expect(await visitReturn("bk1")).toEqual({ page: "pay", url: "https://secure.monei.com/payments/pay-1" });

    await pay("pay-1");

    expect(await getBooking("bk2")).toMatchObject({ state: "confirmed" });
    expect(await visitReturn("bk1")).toEqual({ page: "booking", url: "https://app.cal.com/booking/bk2" });
    expect(server.calcom.listCalls("confirm")).toEqual(["bk2"]);
    expectOneCharge();
  });

  // A slot held without a payment by a reschedule every 119 minutes.
  it("declines the new booking at the first deadline", async () => {
    const { getBooking } = await seedMoved();
    expect(await getBooking("bk2")).toMatchObject({
      state: "pending",
      deadlineAt: Date.UTC(2027, 1, 1, 11),
      dueSK: "0001801479600000#BK#bk2",
    });

    await sweepAfter(minute);

    expect(await getBooking("bk2")).toMatchObject({ state: "closed_unpaid" });
    expect(server.calcom.listCalls("decline")).toEqual(["bk2"]);
    expect(server.monei.get("pay-1").status).toBe("CANCELED");
    expect(server.monei.listCalls("link")).toEqual(["pay-1"]);
  });

  // The new booking gets a deadline and a link of its own, and holds a slot for two hours more.
  it.each<[string, () => { interruptWith: (handler?: (step: string) => void) => void }, string]>([
    ["the cancel of its payment", () => server.monei, "cancel"],
    ["our decline", () => server.calcom, "decline"],
  ])("closes the new booking when it is moved during %s", async (_case, api, during) => {
    const { request, getBooking } = await seedMerchant();
    await request("bk1");
    api().interruptWith((step) => {
      if (step !== during) return;
      api().interruptWith(undefined);
      server.calcom.reschedule("bk1", "bk2");
    });

    await sweepAfter(2 * hour);
    await sweepAfter(20 * minute);

    expect(await getBooking("bk1")).toMatchObject({ state: "moved", movedTo: "bk2" });
    expect(await getBooking("bk2")).toMatchObject({ state: "closed_unpaid", chainId: "bk1" });
    expect(server.monei.listCalls("link")).toEqual(["pay-1"]);
  });

  it("is due at the new start when that comes before the deadline", async () => {
    const { getBooking } = await seedMoved({ start: "2027-02-01T10:59:30.000Z" });

    expect(await getBooking("bk2")).toMatchObject({ state: "pending", dueSK: "0001801479570000#BK#bk2" });
  });

  // The booker paid, and is asked to pay again.
  it("moves a payment that succeeded before its callback came", async () => {
    const { request, sendWebhook, getBooking } = await seedMerchant();
    await request("bk1");
    server.monei.change("pay-1", { status: "SUCCEEDED" });
    server.calcom.reschedule("bk1", "bk2");

    await sendWebhook("bk2");

    expect(await getBooking("bk2")).toMatchObject({ state: "confirmed" });
    expectOneCharge();
  });

  // The callback belongs to a booking that ended as `moved`.
  it.each<[string, (merchant: Merchant) => Promise<void>]>([
    [
      "after two moves",
      async ({ sendWebhook, pay }) => {
        await sendWebhook("bk2");
        server.calcom.reschedule("bk2", "bk3");
        await sendWebhook("bk3");
        await pay("pay-1");
      },
    ],
    [
      "that waited for the lock during two moves",
      async ({ sendWebhook, pay }) => {
        server.calcom.reschedule("bk2", "bk3");
        const raced = interruptTable(takesLock, () => sendWebhook("bk3"));
        // The webhook moves the chain and leaves the confirm to the callback.
        server.calcom.failNext("confirm", 503);
        await pay("pay-1");
        expect(raced.isDone).toBe(true);
      },
    ],
  ])("confirms the live booking by a callback %s", async (_case, run) => {
    const merchant = await seedMerchant();
    await merchant.request("bk1");
    server.calcom.reschedule("bk1", "bk2");

    await run(merchant);

    expect(await merchant.getBooking("bk3")).toMatchObject({ state: "confirmed", paymentId: "pay-1" });
    expect(await merchant.getPayment("pay-1")).toMatchObject({ uid: "bk3" });
    expectOneCharge();
  });

  // The order id of each attempt is the uid of its day, so a double charge would look like another merchant's.
  it("refunds a replaced payment of the old booking that succeeds after the new one is paid", async () => {
    const { request, visitRetry, sendWebhook, pay, getBooking } = await seedMerchant();
    await request("bk1");
    server.calcom.reschedule("bk1", "bk2");
    await sendWebhook("bk2");
    server.monei.change("pay-1", { status: "EXPIRED" });
    expect(await visitRetry("bk1")).toEqual({ page: "pay", url: "https://secure.monei.com/payments/pay-2" });
    expect(server.monei.getBodies("create")).toMatchObject([{ orderId: "bk1" }, { orderId: "bk2" }]);
    await pay("pay-2");

    await pay("pay-1");

    expect(await getBooking("bk2")).toMatchObject({ state: "confirmed", paymentId: "pay-2" });
    expect(server.monei.listCalls("refund")).toEqual(["pay-1"]);
  });

  // One payment confirms two bookings.
  it("changes nothing for a paid payment with the order id of another chain", async () => {
    const { request, pay, getBooking } = await seedMerchant();
    await request("bk1");
    await request("bk2");
    server.monei.change("pay-1", { orderId: "bk2" });

    await pay("pay-1");

    expect(await getBooking("bk1")).toMatchObject({ state: "pending" });
    expect(server.calcom.listCalls("confirm")).toEqual([]);
  });
});

describe("row 16: a booking that the host accepted unpaid is rescheduled", () => {
  // We cancel a booking that the host accepted, or refund a paid one.
  it("never declines the new booking, and confirms it when the money comes", async () => {
    const { request, sendWebhook, pay, getBooking } = await seedMerchant();
    await request("bk1");
    server.calcom.setStatus("bk1", "accepted");
    await sweepAfter(2 * hour);
    server.calcom.reschedule("bk1", "bk2");
    await sendWebhook("bk2");
    await sweepAfter(day);
    expect(await getBooking("bk2")).toMatchObject({ state: "confirmed_unpaid", paymentId: "pay-1" });

    await pay("pay-1");

    expect(await getBooking("bk2")).toMatchObject({ state: "confirmed" });
    expect(server.calcom.listCalls("decline")).toEqual([]);
    expectOneCharge();
  });
});

describe("the host asks for another time: a new booking after a cancel", () => {
  // The booker pays twice for a move that the host asked for.
  it("confirms the new booking with the kept payment", async () => {
    const { sendWebhook, getBooking } = await seedKept();
    server.calcom.reschedule("bk1", "bk2", { start: "2027-04-01T10:00:00.000Z" });

    await sendWebhook("bk2");

    expect(await getBooking("bk1")).toMatchObject({ state: "moved", movedTo: "bk2" });
    const row = await getBooking("bk2");
    expect(row).toMatchObject({ state: "confirmed", paymentId: "pay-1", refundCutoffAt: Date.UTC(2027, 1, 28, 10) });
    // The time of the old cancel would decide about a cancel of the new booking.
    expect(row).not.toHaveProperty("cancelledAt");
    expectOneCharge();
  });

  // A free booking on a payment that went back.
  it.each<[string, () => Promise<Merchant>, string[]]>([
    [
      "was refunded by the rule",
      async () => {
        const merchant = await seedConfirmed();
        await cancel(merchant, "bk1");
        return merchant;
      },
      ["pay-1"],
    ],
    [
      "was kept, and then refunded by the merchant in the dashboard",
      async () => {
        const merchant = await seedKept();
        server.monei.change("pay-1", { status: "REFUNDED", refundedAmount: 5000 });
        return merchant;
      },
      [],
    ],
  ])("asks for a new payment when the first one %s", async (_case, seed, refunds) => {
    const { sendWebhook, pay, getBooking } = await seed();
    server.calcom.reschedule("bk1", "bk2", { start: "2027-04-01T10:00:00.000Z" });

    await sendWebhook("bk2");

    expect(await getBooking("bk2")).toMatchObject({ state: "pending", chainId: "bk2", paymentId: "pay-2" });
    expect(server.monei.listCalls("link")).toEqual(["pay-1", "pay-2"]);
    expect(server.calcom.listCalls("confirm")).toEqual(["bk1"]);
    await pay("pay-2");
    expect(await getBooking("bk2")).toMatchObject({ state: "confirmed" });
    expect(server.monei.listCalls("refund")).toEqual(refunds);
    expect(listLogs("critical")).toEqual([]);
  });

  // A free booking: the merchant gave the money back for the old one.
  it("asks for a new payment when a confirmed booking was refunded in the dashboard and is moved", async () => {
    const { sendWebhook, getBooking, getPayment } = await seedConfirmed();
    server.monei.change("pay-1", { status: "REFUNDED", refundedAmount: 5000 });
    server.calcom.reschedule("bk1", "bk2");

    await sendWebhook("bk2");

    expect(await getBooking("bk1")).toMatchObject({ state: "cancelled_refunded", movedTo: "bk2" });
    expect(await getBooking("bk2")).toMatchObject({ state: "pending", chainId: "bk2", paymentId: "pay-2" });
    expect(await getPayment("pay-1")).toMatchObject({ uid: "bk1" });
    expect(server.calcom.listCalls("confirm")).toEqual(["bk1"]);
    expect(server.monei.listCalls("refund")).toEqual([]);
    expect(listLogs("critical")).toEqual([]);
  });

  // A link for a booking that the host gave the booker, or an error in each sweep.
  it("asks for no payment when the host makes the new booking after the money went back", async () => {
    const { sendWebhook, getBooking } = await seedKept();
    server.monei.change("pay-1", { status: "REFUNDED", refundedAmount: 5000 });
    server.calcom.reschedule("bk1", "bk2", { by: "host" });

    await sendWebhook("bk2");

    const row = await getBooking("bk1");
    expect(row).toMatchObject({ state: "cancelled_kept", movedTo: "bk2" });
    expect(row).not.toHaveProperty("duePK");
    expect(await getBooking("bk2")).toBeUndefined();
    expect(server.monei.listCalls("create")).toEqual(["pay-1"]);
    expect(listLogs("critical")).toEqual([]);
  });

  // The old payment is in an account that we cannot read any more. The merchant must refund it by hand.
  it.each<[string, Parameters<Merchant["setEventType"]>[0], string]>([
    ["asks for a new payment", {}, "booker_pays_twice"],
    ["leaves the new booking to the merchant when the type is off", { status: "stopped" }, "kept_payment_not_moved"],
  ])("%s, with one alarm, when the MONEI account changed", async (_case, eventType, alert) => {
    const { connectionId, setEventType, sendWebhook, getBooking } = await seedKept();
    await setEventType(eventType);
    server.monei.addAccount("pk_test_other", { accountId: "acct-other", livemode: false });
    await patchConnection(connectionId, {
      moneiKey: await server.ctx.secrets.encrypt("pk_test_other"),
      moneiAccountId: "acct-other",
    });
    const readsBefore = server.monei.listCalls("read").length;
    server.calcom.reschedule("bk1", "bk2", { start: "2027-04-01T10:00:00.000Z" });

    await sendWebhook("bk2");
    await sendWebhook("bk1");

    expect(await getBooking("bk1")).toMatchObject({ state: "cancelled_kept" });
    const links = server.monei.listCalls("link");
    if (alert === "booker_pays_twice") {
      expect(await getBooking("bk2")).toMatchObject({ state: "pending", chainId: "bk2", paymentId: "pay-2" });
      expect(links).toEqual(["pay-1", "pay-2"]);
    } else {
      expect(await getBooking("bk2")).toBeUndefined();
      expect(links).toEqual(["pay-1"]);
    }
    expect(server.monei.listCalls("read").slice(readsBefore)).not.toContain("pay-1");
    expect(listLogs("critical")).toEqual([alert]);
  });

  /** Runs `act` before the first read of bk2 that comes after the one of the claim. */
  function interruptFirstRead(act: () => Promise<void> | void) {
    server.calcom.interruptWith(async (step, uid) => {
      if (step === "read" && uid === "bk2" && server.calcom.listCalls("read").filter((id) => id === "bk2").length === 2) await act();
    });
  }

  // Paid, for a slot in the future, and never confirmed: the old start says nothing about the new booking.
  it.each<[string, () => void]>([
    ["does not answer for two hours", () => server.calcom.failEvery("read", 503)],
    ["does not show it for a moment", () => server.calcom.failNext("read", 404)],
  ])("confirms a booking made 8 days after the start of the kept one when Cal.com %s", async (_case, fail) => {
    const { sendWebhook, getBooking } = await seedKept();
    vi.setSystemTime(Date.UTC(2027, 2, 9, 11));
    server.calcom.reschedule("bk1", "bk2", { start: "2027-04-01T10:00:00.000Z" });
    interruptFirstRead(fail);

    await sendWebhook("bk2");
    expect(await getBooking("bk2")).toBeUndefined();
    for (const wait of [5, 10, 20, 40, 60]) await sweepAfter(wait * minute);
    server.calcom.endOutages();
    await sweepAfter(hour);

    expect(await getBooking("bk2")).toMatchObject({ state: "confirmed", start: Date.UTC(2027, 3, 1, 10) });
    expect(server.calcom.listCalls("confirm")).toEqual(["bk1", "bk2"]);
    expectOneCharge();
  });

  // The same after the row of the old booking has ended: only the scan knows the new one.
  it("confirms the new booking when the merchant signs in again 8 days after the old start", async () => {
    const { connectionId, sendWebhook, getBooking } = await seedKept();
    server.calcom.reschedule("bk1", "bk2", { start: "2027-04-01T10:00:00.000Z" });
    interruptFirstRead(() => {
      server.calcom.failNext("read", 503);
      return patchConnection(connectionId, { status: "needs_reconnect" });
    });
    await sendWebhook("bk2");
    expect(await getBooking("bk2")).toBeUndefined();

    vi.setSystemTime(Date.UTC(2027, 2, 9, 11));
    for (const wait of [0, 60]) await sweepAfter(wait * minute);
    await patchConnection(connectionId, { status: "active" });
    await sweepAfter(hour);

    expect(server.calcom.listCalls("confirm")).toEqual(["bk1", "bk2"]);
    expectOneCharge();
  });

  // The booker pays twice, and nobody knows.
  it("reports a new payment when MONEI does not return the kept one for an hour", async () => {
    const { sendWebhook, getBooking } = await seedKept();
    await sweepAfter(0);
    server.calcom.reschedule("bk1", "bk2", { start: "2027-04-01T10:00:00.000Z" });
    server.monei.interruptWith((step, id) => {
      if (step === "read" && id === "pay-1") server.monei.failNext("read", 404);
    });

    await sendWebhook("bk2");
    for (const wait of [5, 10, 20]) await sweepAfter(wait * minute);
    expect(await getBooking("bk2")).toBeUndefined();
    for (const wait of [40, 5]) await sweepAfter(wait * minute);

    expect(await getBooking("bk2")).toMatchObject({ state: "pending", chainId: "bk2", paymentId: "pay-2" });
    expect(listLogs("critical")).toEqual(["booker_pays_twice"]);
  });

  // The same, when the read of the new booking fails at that moment.
  it("reports a kept payment of another MONEI account also when Cal.com does not show the new booking once", async () => {
    const { connectionId, sendWebhook, getBooking } = await seedKept();
    server.monei.addAccount("pk_test_other", { accountId: "acct-other", livemode: false });
    await patchConnection(connectionId, {
      moneiKey: await server.ctx.secrets.encrypt("pk_test_other"),
      moneiAccountId: "acct-other",
    });
    server.calcom.reschedule("bk1", "bk2", { start: "2027-04-01T10:00:00.000Z" });
    interruptFirstRead(() => server.calcom.failNext("read", 404));

    await sendWebhook("bk2");
    for (const wait of [5, 5]) await sweepAfter(wait * minute);

    expect(await getBooking("bk2")).toMatchObject({ state: "pending", chainId: "bk2", paymentId: "pay-2" });
    expect(listLogs("critical")).toEqual(["booker_pays_twice"]);
  });

  // Paid for a slot that we never confirmed: the row must not leave its work a week after the new start.
  it("keeps the new booking open when we read it but could not confirm it", async () => {
    const { connectionId, sendWebhook, getBooking } = await seedKept();
    server.calcom.reschedule("bk1", "bk2", { start: "2027-03-02T10:00:00.000Z" });
    server.calcom.failNext("confirm", 503);
    await sendWebhook("bk2");
    expect(await getBooking("bk2")).toMatchObject({ state: "confirmed", start: Date.UTC(2027, 2, 2, 10) });
    await patchConnection(connectionId, { status: "needs_reconnect" });

    vi.setSystemTime(Date.UTC(2027, 2, 9, 11));
    for (const wait of [0, 60]) await sweepAfter(wait * minute);
    expect(await getBooking("bk2")).toHaveProperty("duePK");
    await patchConnection(connectionId, { status: "active" });
    await sweepAfter(hour);

    expect(server.calcom.listCalls("confirm")).toEqual(["bk1", "bk2", "bk2"]);
    expect(await getBooking("bk2")).not.toHaveProperty("duePK");
    expectOneCharge();
  });

  // A row with work for good keeps the connection from its purge.
  it("ends the work on a new booking that was accepted and that we cannot read a week after its start", async () => {
    const { connectionId, sendWebhook, getBooking } = await seedKept();
    server.calcom.reschedule("bk1", "bk2", { start: "2027-03-02T10:00:00.000Z" });
    await sendWebhook("bk2");
    expect(await getBooking("bk2")).toHaveProperty("checkPK");
    await patchConnection(connectionId, { status: "needs_reconnect" });

    vi.setSystemTime(Date.UTC(2027, 2, 9, 11));
    await sweepAfter(0);

    const row = await getBooking("bk2");
    expect(row).toMatchObject({ state: "confirmed" });
    expect(row).not.toHaveProperty("duePK");
    expect(row).not.toHaveProperty("checkPK");
    // No alarm of its own for each old booking of the merchant.
    expect(listLogs("critical")).toEqual(["needs_reconnect"]);
  });

  // The second charge must wait until we know that the first one cannot be used.
  it.each([503, 404])("does not ask for a new payment after one %i about the kept one", async (status) => {
    const { sendWebhook, getBooking } = await seedKept();
    server.calcom.reschedule("bk1", "bk2", { start: "2027-04-01T10:00:00.000Z" });
    server.monei.failNext("read", status);

    await sendWebhook("bk2");
    expect(await getBooking("bk2")).toBeUndefined();
    await sweepAfter(5 * minute);

    expect(await getBooking("bk2")).toMatchObject({ state: "confirmed", paymentId: "pay-1" });
    expectOneCharge();
  });
});

describe("a rescheduled booking that starts a chain of its own", () => {
  // A slot held with no link and no decline.
  it.each<[string, () => Promise<Merchant>, string?]>([
    [
      "whose first booking was never paid and is closed",
      async () => {
        const merchant = await seedMerchant();
        await merchant.request("bk1");
        await cancel(merchant, "bk1");
        return merchant;
      },
    ],
    [
      "whose first booking was made before MONEI was on",
      async () => {
        const merchant = await seedMerchant();
        await merchant.request("bk1", { createdAt: "2027-01-30T09:00:00.000Z" });
        return merchant;
      },
    ],
    [
      "whose first booking moved to another one already",
      async () => {
        const merchant = await seedConfirmed();
        server.calcom.reschedule("bk1", "bk2");
        await merchant.sendWebhook("bk2");
        return merchant;
      },
    ],
    [
      "whose first booking left its successor to pay again already",
      async () => {
        const merchant = await seedKept();
        server.monei.change("pay-1", { status: "REFUNDED", refundedAmount: 5000 });
        server.calcom.reschedule("bk1", "bk2", { start: "2027-04-01T10:00:00.000Z" });
        await merchant.sendWebhook("bk2");
        return merchant;
      },
    ],
    [
      "whose first booking left its successor to pay again already, and still names that one",
      async () => {
        const merchant = await seedKept();
        server.monei.change("pay-1", { status: "REFUNDED", refundedAmount: 5000 });
        server.calcom.reschedule("bk1", "bk2", { start: "2027-04-01T10:00:00.000Z" });
        await merchant.sendWebhook("bk2");
        return merchant;
      },
      "bk2",
    ],
  ])("gets its own link when it is one %s", async (_case, seed, toUid) => {
    const { sendWebhook, getBooking } = await seed();
    server.calcom.reschedule("bk1", "bkNew", { start: "2027-04-02T10:00:00.000Z", toUid });

    await sendWebhook("bkNew");

    const row = await getBooking("bkNew");
    expect(row).toMatchObject({ state: "pending", chainId: "bkNew" });
    expect(server.monei.listCalls("link").at(-1)).toBe(row?.paymentId);
    expect(server.monei.getBodies("create").at(-1)).toMatchObject({ orderId: "bkNew" });
  });

  // The first money is kept and a second one is asked for, and nobody knows.
  it("reports a new chain after a lost booking when a paid one can be its first", async () => {
    const { sendWebhook, getBooking } = await seedConfirmed();
    await sweepAfter(0);
    server.calcom.reschedule("bk1", "bk2");
    server.calcom.reschedule("bk2", "bk3");
    server.calcom.remove("bk2");

    await expect(sendWebhook("bk3")).rejects.toThrow("404");
    await sweepAfter(59 * minute);
    expect(await getBooking("bk3")).toBeUndefined();
    await sweepAfter(5 * minute);
    expect(await getBooking("bk3")).toMatchObject({ state: "pending", chainId: "bk3" });
    expect(listLogs("critical")).toEqual(["booker_may_pay_twice"]);
    await sweepAfter(day);
    await sweepAfter(day);

    // The old chain cannot go on to the booking that is gone.
    expect(listLogs("critical")).toEqual(["booker_may_pay_twice", "paid_booking_gone"]);
  });

  // The booker paid, has no booking, and nobody knows.
  it("reports a kept payment once when the booking that came after it is gone", async () => {
    const { sendWebhook, getBooking } = await seedKept();
    server.calcom.reschedule("bk1", "bk2", { start: "2027-04-01T10:00:00.000Z" });
    server.calcom.remove("bk2");

    await sendWebhook("bk1");
    await sweepAfter(hour);
    await sweepAfter(hour);
    await sendWebhook("bk1");

    expect(await getBooking("bk1")).toMatchObject({ state: "cancelled_kept" });
    expect(listLogs("critical")).toEqual(["paid_booking_gone"]);
  });

  /** Every read of `uid` gets `answer`, and the ones of the other bookings work. */
  function failReadsOf(uid: string, answer: number) {
    server.calcom.interruptWith((step, id) => {
      if (step === "read" && id === uid) server.calcom.failNext("read", answer);
    });
  }

  // The outage is long enough to end the old row, but the 404 after it says nothing before its hour is over.
  it("reports a paid booking once when the one after it is gone after an outage, 8 days after the start", async () => {
    const { sendWebhook, getBooking } = await seedConfirmed();
    vi.setSystemTime(Date.UTC(2027, 2, 9, 11));
    await sweepAfter(0);
    server.calcom.reschedule("bk1", "bk2", { start: "2027-04-01T10:00:00.000Z" });
    failReadsOf("bk2", 503);
    await sendWebhook("bk1");
    for (const wait of [5, 10]) await sweepAfter(wait * minute);
    server.calcom.interruptWith(undefined);
    server.calcom.remove("bk2");

    for (const wait of [20, 40]) await sweepAfter(wait * minute);
    expect(await getBooking("bk1")).toHaveProperty("duePK");
    await sweepAfter(hour);

    expect(await getBooking("bk1")).not.toHaveProperty("duePK");
    expect(listLogs("critical")).toEqual(["paid_booking_gone"]);
  });

  // The booker paid and waits for an answer, and nobody knows. Or an alarm for each scan that finds the new booking.
  it("reports a paid booking once when Cal.com refuses to show the one after it, 8 days after the start", async () => {
    await seedConfirmed();
    vi.setSystemTime(Date.UTC(2027, 2, 9, 11));
    await sweepAfter(0);
    server.calcom.reschedule("bk1", "bk2", { start: "2027-04-01T10:00:00.000Z" });
    failReadsOf("bk2", 403);

    // All within the 3 hours after which a scan that is not complete has an alarm of its own.
    for (const wait of [16, 20, 20, 21, 20, 20, 20, 21]) await sweepAfter(wait * minute);

    // The row ended twice: the scan gave it work again.
    expect(listLogs("warning").filter((event) => event === "booking_not_read")).toHaveLength(2);
    expect(listLogs("critical")).toEqual(["booking_not_checked"]);
  });

  // The booker pays a second time because one read found nothing.
  it("finds the paid chain in the next scan when Cal.com does not return the booking in between once", async () => {
    const { sendWebhook, getBooking } = await seedConfirmed();
    server.calcom.reschedule("bk1", "bk2");
    server.calcom.reschedule("bk2", "bk3");
    server.calcom.interruptWith((step, uid) => {
      if (step !== "read" || uid !== "bk2") return;
      server.calcom.interruptWith(undefined);
      server.calcom.failNext("read", 404);
    });

    await expect(sendWebhook("bk3")).rejects.toThrow("404");
    await sweepAfter(5 * minute);

    expect(await getBooking("bk3")).toMatchObject({ state: "confirmed", chainId: "bk1", paymentId: "pay-1" });
    expectOneCharge();
  });

  // A slot held for good with no link, and a scan that never ends.
  it("gives a booking its own link when the chain is at an earlier one that is gone", async () => {
    const { sendWebhook, getBooking } = await seedConfirmed();
    await sweepAfter(0);
    server.calcom.reschedule("bk1", "bk2");
    await sendWebhook("bk2");
    server.calcom.reschedule("bk2", "bk3");
    server.calcom.remove("bk2");
    await sendWebhook("bk2");
    expect(await getBooking("bk1")).toMatchObject({ state: "moved", movedTo: "bk2" });

    for (const wait of [5, 10, 20, 40, 5]) await sweepAfter(wait * minute);

    expect(await getBooking("bk3")).toMatchObject({ state: "pending", chainId: "bk3", paymentId: "pay-2" });
    expect(listLogs("critical")).toEqual(["paid_booking_gone", "booker_may_pay_twice"]);
  });

  // One booking that Cal.com refuses to show would stop each scan before the ones after it.
  it("scans on, with no alarm, past a booking whose earlier one we may not read", async () => {
    const { add, getBooking, getConnection } = await seedMerchant();
    add("bk0");
    server.calcom.reschedule("bk0", "bk1");
    add("bk2", { attendees: [{ email: "eva@example.com", timeZone: "Europe/Madrid", language: "en" }] });
    server.calcom.interruptWith((step, uid) => {
      if (step === "read" && uid === "bk0") server.calcom.failNext("read", 403);
    });

    await sweepAfter(0);

    expect(await getBooking("bk1")).toMatchObject({ state: "pending", chainId: "bk1" });
    expect((await getBooking("bk1"))?.linkSentAt).toBeDefined();
    expect((await getBooking("bk2"))?.linkSentAt).toBeDefined();
    expect((await getConnection())?.lastScanAt).toBe(Date.UTC(2027, 1, 1, 9));
    expect(listLogs("critical")).toEqual([]);
  });

  // Its link would wait for the next scan, up to 20 minutes.
  it("gives the second booking after one reschedule its link at once when the first one takes the chain", async () => {
    const { sendWebhook, getBooking } = await seedConfirmed();
    server.calcom.reschedule("bk1", "bk2");
    server.calcom.reschedule("bk1", "bk3", { toUid: "bk2" });

    await sendWebhook("bk3");

    expect(await getBooking("bk2")).toMatchObject({ state: "confirmed", chainId: "bk1", paymentId: "pay-1" });
    expect(await getBooking("bk3")).toMatchObject({ state: "pending", chainId: "bk3", paymentId: "pay-2" });
    expect(server.monei.listCalls("link")).toEqual(["pay-1", "pay-2"]);
  });

  // A slot held with no link, no decline and no alarm: a later scan starts an hour before the last one.
  it("finds the second booking after one reschedule in the next scan when every webhook got lost", async () => {
    const { getBooking, getConnection } = await seedConfirmed();
    server.calcom.reschedule("bk1", "bk2");
    server.calcom.reschedule("bk1", "bk3", { toUid: "bk2" });

    await sweepAfter(2 * hour);
    expect(await getBooking("bk2")).toMatchObject({ state: "confirmed", chainId: "bk1" });
    expect((await getConnection())?.lastScanAt).toBeUndefined();
    await sweepAfter(5 * minute);

    expect(await getBooking("bk3")).toMatchObject({ state: "pending", chainId: "bk3", paymentId: "pay-2" });
    expect((await getConnection())?.lastScanAt).toBe(Date.UTC(2027, 1, 1, 11, 5));
  });

  // A daily alarm for each merchant who has a rescheduled booking without us.
  it("ends a scan with a rescheduled booking that is not ours", async () => {
    const { add, getBooking, getConnection } = await seedMerchant();
    add("bk1", { hostId: 1 });
    server.calcom.reschedule("bk1", "bk2");

    await sweepAfter(0);

    expect(await getBooking("bk2")).toBeUndefined();
    expect((await getConnection())?.lastScanAt).toBe(Date.UTC(2027, 1, 1, 9));
  });

  // One booker with two links that both take money.
  it.each<[string, () => void, object, { status: string }]>([
    ["closes the payment of an unpaid old chain", () => undefined, { state: "closed_unpaid" }, { status: "CANCELED" }],
    [
      "gives back a payment that succeeds while the old chain ends",
      () =>
        server.monei.interruptWith((step, id) => {
          if (step === "cancel") server.monei.change(id, { status: "SUCCEEDED" });
        }),
      { state: "cancelled_refunded" },
      { status: "REFUNDED" },
    ],
  ])("%s after a walk that was too long", async (_case, prepare, row, payment) => {
    const merchant = await seedMerchant();
    await merchant.request("bk1");
    for (let count = 1; count <= 11; count += 1) server.calcom.reschedule(`bk${count}`, `bk${count + 1}`);
    await merchant.sendWebhook("bk12");
    prepare();

    await sweepAfter(2 * hour - minute);
    await merchant.sendWebhook("bk1");

    expect(await merchant.getBooking("bk11")).toMatchObject({ chainId: "bk1", ...row });
    expect(server.monei.get("pay-1")).toMatchObject(payment);
    expect(server.monei.listCalls("refund")).toEqual(payment.status === "REFUNDED" ? ["pay-1"] : []);
  });

  // The merchant has the first money, a second link goes out, and nobody knows.
  it("reports a new chain after a walk that was too long when a kept payment can be its first", async () => {
    const { sendWebhook, getBooking } = await seedKept();
    for (let count = 1; count <= 11; count += 1) {
      server.calcom.reschedule(`bk${count}`, `bk${count + 1}`, { start: "2027-04-01T10:00:00.000Z" });
    }

    await sendWebhook("bk12");

    expect(await getBooking("bk12")).toMatchObject({ state: "pending", chainId: "bk12", paymentId: "pay-2" });
    expect(listLogs("critical")).toEqual(["booker_may_pay_twice"]);
  });

  // An endless walk, or the money of both chains kept.
  it("stops the walk after 10 bookings, and gives the money of the old chain back", async () => {
    const { sendWebhook, getBooking } = await seedConfirmed();
    for (let count = 1; count <= 11; count += 1) server.calcom.reschedule(`bk${count}`, `bk${count + 1}`);

    await sendWebhook("bk12");

    expect(listLogs("warning")).toEqual(["reschedule_walk_stopped"]);
    expect(await getBooking("bk12")).toMatchObject({ state: "pending", chainId: "bk12", paymentId: "pay-2" });
    await sweepAfter(day);
    expect(await getBooking("bk11")).toMatchObject({ state: "cancelled_refunded", chainId: "bk1" });
    expect(server.monei.get("pay-1").status).toBe("REFUNDED");
  });
});

describe("a rescheduled booking of another event type or host", () => {
  const later = "2027-04-01T10:00:00.000Z";
  const otherType = { start: later, eventType: { id: 102 } };

  /** Event type 102 costs 90 EUR. */
  function addOtherType({ setEventType }: Merchant) {
    return setEventType({ title: "Long consultation", amount: 9000 }, 102);
  }

  // The new booking has no payment of its own, or the first one is refunded against its rule.
  it.each<[string, number, string, string[]]>([
    ["refunds a booking that was moved in time", Date.UTC(2027, 1, 28, 9), "cancelled_refunded", ["pay-1"]],
    ["keeps the money of a booking that was moved too late", Date.UTC(2027, 1, 28, 12), "cancelled_kept", []],
  ])("%s, and asks for a payment of the new one", async (_case, movedAt, state, refunds) => {
    const merchant = await seedConfirmed();
    await addOtherType(merchant);
    vi.setSystemTime(movedAt);
    server.calcom.reschedule("bk1", "bk2", otherType);

    await merchant.sendWebhook("bk2");
    await sweepAfter(0);

    expect(await merchant.getBooking("bk1")).toMatchObject({ state, paymentId: "pay-1" });
    expect(await merchant.getBooking("bk1")).not.toHaveProperty("duePK");
    expect(server.monei.listCalls("refund")).toEqual(refunds);
    expect(await merchant.getBooking("bk2")).toMatchObject({ state: "pending", chainId: "bk2", paymentId: "pay-2" });
    expect(server.monei.getBodies("create").at(-1)).toMatchObject({ orderId: "bk2", amount: 9000 });
    expect(server.monei.listCalls("link")).toEqual(["pay-1", "pay-2"]);
    expect(server.calcom.listCalls("confirm")).toEqual(["bk1"]);
    await merchant.pay("pay-2");
    expect(await merchant.getBooking("bk2")).toMatchObject({ state: "confirmed" });
    expect(listLogs("critical")).toEqual([]);
  });

  // We answer a booking for the merchant that has nothing to do with us.
  it.each<[string, Parameters<typeof server.calcom.reschedule>[2]]>([
    ["of a type without payments", { eventType: { id: 103 } }],
    ["with another host", { hosts: [{ id: 999 }] }],
    ["without a type, while Cal.com still shows the type of the first one", { eventType: null }],
  ])("refunds a booking moved in time to one %s, and leaves that one alone", async (_case, fields) => {
    const { getBooking } = await seedConfirmed();
    server.calcom.reschedule("bk1", "bk2", { start: later, ...fields });

    await sweepAfter(day);

    expect(await getBooking("bk1")).toMatchObject({ state: "cancelled_refunded" });
    expect(server.monei.get("pay-1").status).toBe("REFUNDED");
    expect(await getBooking("bk2")).toBeUndefined();
    expect(server.calcom.listCalls("confirm")).toEqual(["bk1"]);
    expect(server.calcom.listCalls("decline")).toEqual([]);
    expect(server.monei.listCalls("create")).toEqual(["pay-1"]);
    expect(listLogs("critical")).toEqual([]);
  });

  // The link of the first booking still works for the new one, or its late money stays with the merchant.
  it("ends an unpaid booking with its payment, and gives money back that comes late", async () => {
    const merchant = await seedMerchant();
    await addOtherType(merchant);
    await merchant.request("bk1");
    server.calcom.reschedule("bk1", "bk2", otherType);

    await merchant.sendWebhook("bk2");
    await sweepAfter(0);

    expect(await merchant.getBooking("bk1")).toMatchObject({ state: "closed_unpaid" });
    expect(server.monei.get("pay-1").status).toBe("CANCELED");
    await merchant.pay("pay-1");
    expect(server.monei.get("pay-1").status).toBe("REFUNDED");
    expect(await merchant.getBooking("bk2")).toMatchObject({ state: "pending", chainId: "bk2", paymentId: "pay-2" });
    expect(server.calcom.listCalls("confirm")).toEqual([]);
  });

  // A slot held with no link, for as long as the first booking goes on.
  it("gives a booking of another type its own link at once when the first one is still accepted", async () => {
    const merchant = await seedConfirmed();
    await addOtherType(merchant);

    await merchant.request("bk2", { eventType: { id: 102 }, rescheduledFromUid: "bk1" });
    await sweepAfter(0);

    expect(await merchant.getBooking("bk1")).toMatchObject({ state: "confirmed", paymentId: "pay-1" });
    expect(await merchant.getBooking("bk2")).toMatchObject({ state: "pending", chainId: "bk2", paymentId: "pay-2" });
    expect(server.monei.listCalls("refund")).toEqual([]);
  });

  // A slot held with no link: the first booking still looks as if it could take the next one.
  it("gives each booking after a kept one its own link when the first of them is of another type", async () => {
    const merchant = await seedKept();
    await addOtherType(merchant);
    server.calcom.reschedule("bk1", "bk2", otherType);
    await merchant.sendWebhook("bk2");
    await sweepAfter(0);
    server.calcom.reschedule("bk1", "bk3", { start: later, toUid: "bk2" });

    await merchant.sendWebhook("bk3");

    expect(await merchant.getBooking("bk1")).toMatchObject({ state: "cancelled_kept" });
    expect(await merchant.getBooking("bk2")).toMatchObject({ state: "pending", chainId: "bk2", paymentId: "pay-2" });
    expect(await merchant.getBooking("bk3")).toMatchObject({ state: "pending", chainId: "bk3", paymentId: "pay-3" });
    expect(server.calcom.listCalls("confirm")).toEqual(["bk1"]);
    expect(server.monei.listCalls("refund")).toEqual([]);
  });

  // The kept money still looks free for the next booking, and the row has no work left to correct that.
  it("keeps the money and names the new booking in one write, when the Lambda stops right after it", async () => {
    const { sendWebhook, getBooking } = await seedConfirmed();
    vi.setSystemTime(Date.UTC(2027, 1, 28, 12));
    server.calcom.reschedule("bk1", "bk2", otherType);

    await stopAfterWrite(
      () => sendWebhook("bk1"),
      async () => (await getBooking("bk1"))?.state === "cancelled_kept",
    );

    expect(await getBooking("bk1")).toMatchObject({ state: "cancelled_kept", movedTo: "bk2" });
  });

  // The booker paid, and the merchant deletes the event type before we read the new booking.
  it("confirms the new booking with the same payment when Cal.com shows the type of neither", async () => {
    const { sendWebhook, getBooking } = await seedConfirmed();
    server.calcom.reschedule("bk1", "bk2", { eventType: null });
    server.calcom.setStatus("bk1", "cancelled", { eventType: null });

    await sendWebhook("bk2");

    expect(await getBooking("bk2")).toMatchObject({ state: "confirmed", chainId: "bk1", paymentId: "pay-1" });
    expect(listLogs("warning")).toEqual(["reschedule_type_unknown"]);
    expectOneCharge();
  });

  // An unpaid row holds up the purge for good.
  it("ends an unpaid booking when Cal.com refuses to show the new one until a week after the start", async () => {
    const { request, sendWebhook, getBooking } = await seedMerchant();
    await request("bk1");
    server.calcom.reschedule("bk1", "bk2");
    server.calcom.interruptWith((step, uid) => {
      if (step === "read" && uid === "bk2") server.calcom.failNext("read", 403);
    });
    await sendWebhook("bk1");
    vi.setSystemTime(Date.UTC(2027, 2, 8, 11));

    await sweepAfter(0);

    const row = await getBooking("bk1");
    expect(row).toMatchObject({ state: "closed_unpaid" });
    expect(row).not.toHaveProperty("duePK");
  });
});
