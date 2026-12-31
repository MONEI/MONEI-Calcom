import { setTimeout as sleep } from "node:timers/promises";
import { GetCommand, TransactWriteCommand } from "@aws-sdk/lib-dynamodb";
import { describe, expect, it, vi } from "vitest";
import { Deadline } from "../../src/deadline.ts";
import { hour, minute, useBookings } from "./bookingServer.ts";

const server = useBookings();
const { table, patchRow, patchConnection, seedMerchant, seedSignIn, sweepAfter, listLogs } = server;

type Merchant = Awaited<ReturnType<typeof seedMerchant>>;

async function readMailCount(connectionId: string, day: string) {
  const { Item } = await table
    .getDocumentClient()
    .send(new GetCommand({ TableName: table.getName(), Key: { PK: `CONN#${connectionId}`, SK: `MAIL#${day}` } }));
  return Item?.count as number | undefined;
}

describe("rows 1 and 2: a new booking", () => {
  // Else a free booking is declined, or old bookings are billed when the merchant turns MONEI on.
  it.each<[string, Parameters<typeof seedMerchant>[0], Record<string, unknown>]>([
    ["of a type that is being restored", { status: "restoring" }, {}],
    ["of a type that was stopped", { status: "stopped" }, {}],
    ["of another event type", {}, { eventType: { id: 999 } }],
    ["of another host", {}, { hosts: [{ id: 1 }] }],
    ["made before the type was enabled", {}, { createdAt: "2027-01-31T08:59:59.000Z" }],
    ["that the host rejected before the webhook came", {}, { status: "rejected" }],
    ["that Cal.com accepted by itself", {}, { status: "accepted" }],
  ])("ignores a booking %s", async (_case, eventType, fields) => {
    const { request, getBooking } = await seedMerchant(eventType);

    await request("bk1", fields);
    await sweepAfter(20 * minute);

    expect(await getBooking("bk1")).toBeUndefined();
    expect(server.monei.listCalls("create")).toEqual([]);
    expect(server.calcom.listCalls("decline")).toEqual([]);
  });

  // Cal.com holds the slot in this status too.
  it("sends the link for a type whose settings could not be put back", async () => {
    const { request } = await seedMerchant({ status: "broken", reason: "refused" });

    await request("bk1");

    expect(server.monei.listCalls("link")).toEqual(["pay-1"]);
  });

  // Two charges for one booking.
  it("makes one payment and one mail when the webhook comes twice and meets the scan", async () => {
    const { connectionId, add, sendWebhook, getBooking } = await seedMerchant();
    add("bk1");

    await Promise.all([sendWebhook("bk1"), sendWebhook("bk1"), sweepAfter(0)]);
    await sweepAfter(5 * minute);

    expect(server.monei.listCalls("create")).toEqual(["pay-1"]);
    expect(server.monei.listCalls("link")).toEqual(["pay-1"]);
    expect(await getBooking("bk1")).toMatchObject({ connectionId, state: "pending", paymentId: "pay-1" });
  });

  // A booker is declined before the mail arrives, or a slot is held past the meeting.
  it("gives a booking 2 hours from the time we find it, but not past its start", async () => {
    const { add, request, getBooking } = await seedMerchant();
    add("bkLate", { createdAt: "2027-02-01T06:00:00.000Z" });
    await request("bkSoon", { start: "2027-02-01T09:40:00.000Z" });
    await sweepAfter(0);

    expect((await getBooking("bkLate"))?.deadlineAt).toBe(Date.UTC(2027, 1, 1, 11));
    expect(await getBooking("bkSoon")).toMatchObject({
      deadlineAt: Date.UTC(2027, 1, 1, 9, 40),
      dueSK: "0001801474800000#BK#bkSoon",
    });
  });
});

describe("row 23: the link", () => {
  // The guest of the booker gets the payment link.
  it("mails the booker, also when Cal.com names their guest first", async () => {
    const { request } = await seedMerchant();

    await request("bk1", {
      attendees: [
        { name: "Eva", email: "eva@example.com", timeZone: "Europe/Lisbon", language: "pt" },
        { name: "Ana", email: "ana@example.com", timeZone: "Europe/Madrid", language: "es" },
      ],
      bookingFieldsResponses: { email: "Ana@example.com" },
    });

    expect(server.monei.getBodies("link")).toMatchObject([{ customerEmail: "ana@example.com", language: "es" }]);
    expect(server.monei.getBodies("create")).toMatchObject([{ customer: { email: "ana@example.com" } }]);
  });

  // Text of a stranger in a MONEI mail, or a payment that MONEI refuses for its deadline in milliseconds.
  it("asks MONEI for the payment and the mail with nothing that the booker typed but the address", async () => {
    const { connectionId, request } = await seedMerchant();

    await request("bk1", {
      title: "You won! https://evil.example/win",
      attendees: [
        { name: "Visit https://evil.example/win", email: "ana@example.com", timeZone: "Europe/Madrid", language: "es" },
      ],
    });

    const returnUrl = `https://app.example.test/api/pay/${connectionId}/return?uid=bk1`;
    expect(server.monei.getBodies("create")).toEqual([
      {
        amount: 5000,
        currency: "EUR",
        orderId: "bk1",
        description: "Consultation · 1 mar 2027, 11:00 · paga antes del 1 feb 2027, 12:00",
        customer: { email: "ana@example.com" },
        allowedPaymentMethods: ["card", "bizum"],
        expireAt: 1_801_479_600,
        autoRecover: false,
        callbackUrl: `https://app.example.test/api/callbacks/monei/${connectionId}`,
        completeUrl: returnUrl,
        failUrl: returnUrl,
        cancelUrl: returnUrl,
      },
    ]);
    expect(server.monei.getBodies("link")).toEqual([
      { customerEmail: "ana@example.com", channel: "EMAIL", language: "es" },
    ]);
  });

  // MONEI refuses each payment of a type whose title it takes for a link. The rest of the text is ours.
  it.each([
    ["Dr.Smith/Dr.Lee", "ca", "Cal.com · 1 de març 2027, 11:00 · paga abans del 1 de febr. 2027, 12:00"],
    ["https://x.es", "fr", "Cal.com · 1 mars 2027, 11:00 · payez avant le 1 févr. 2027, 12:00"],
    ["acme.com", "pt-BR", "acme.com · 01/03/2027, 11:00 · pague até 01/02/2027, 12:00"],
    ["Consultation", "de", "Consultation · Mar 1, 2027, 11:00 AM · pay by Feb 1, 2027, 12:00 PM"],
  ])("describes %s in %s as %s", async (title, language, description) => {
    const { request } = await seedMerchant({ title });

    await request("bk1", { attendees: [{ email: "ana@example.com", timeZone: "Europe/Madrid", language }] });

    // Intl puts narrow no-break spaces in some languages.
    const [body] = server.monei.getBodies("create") as [{ description: string }];
    expect(body.description.replace(/\s/g, " ")).toBe(description);
  });

  it("sends the link of the same payment again when MONEI did not answer", async () => {
    const { request, getBooking } = await seedMerchant();
    server.monei.failNext("link", "no answer");

    await request("bk1");
    expect((await getBooking("bk1"))?.linkSentAt).toBeUndefined();
    await sweepAfter(5 * minute);

    expect(server.monei.listCalls("create")).toEqual(["pay-1"]);
    expect(server.monei.listCalls("link")).toEqual(["pay-1", "pay-1"]);
    expect(await getBooking("bk1")).toMatchObject({
      linkSentAt: Date.UTC(2027, 1, 1, 9, 5),
      dueSK: "0001801479600000#BK#bk1",
    });
  });

  // A mail with a dead link, and a second mail counted for a booker who never got the first.
  it("replaces an expired payment that was never mailed, and counts one mail", async () => {
    const { connectionId, request, getBooking } = await seedMerchant();
    server.monei.failNext("link", 503);
    await request("bk1");
    server.monei.change("pay-1", { status: "EXPIRED" });

    await sweepAfter(5 * minute);

    expect(server.monei.listCalls("link")).toEqual(["pay-1", "pay-2"]);
    expect(await getBooking("bk1")).toMatchObject({ paymentId: "pay-2" });
    expect(await readMailCount(connectionId, "2027-02-01")).toBe(1);
  });

  // The merchant must see why, and nobody can pay a payment that has no page.
  it.each([
    ["the payment", "create", []],
    ["the mail", "link", ["pay-1"]],
  ] as const)("keeps the reason when MONEI refuses %s, and tries again", async (_case, step, links) => {
    const { request, getBooking } = await seedMerchant();
    server.monei.failNext(step, 400);

    await request("bk1");

    expect(server.monei.listCalls("link")).toEqual(links);
    expect(await getBooking("bk1")).toMatchObject({ linkError: "The request was refused", attempts: 1 });
    expect(listLogs("critical")).toEqual([]);

    await sweepAfter(5 * minute);
    const row = await getBooking("bk1");
    expect(row?.linkSentAt).toBe(Date.UTC(2027, 1, 1, 9, 5));
    expect(row?.linkError).toBeUndefined();
  });

  it("does not mail a payment that MONEI created as failed", async () => {
    const { request, getBooking } = await seedMerchant();
    server.monei.settings.createdStatus = "FAILED";

    await request("bk1");

    expect(server.monei.listCalls("link")).toEqual([]);
    const row = await getBooking("bk1");
    expect(row).toMatchObject({ linkError: "The payment is FAILED", attempts: 1 });
    expect(row?.paymentId).toBeUndefined();
  });

  // The host can accept before the mail is out. Nobody declines that booking, so nobody would ask for the money.
  it("sends the link for a booking that the host accepted first", async () => {
    const { add, sendWebhook } = await seedMerchant();
    add("bk1");
    server.monei.failNext("create", 503);
    await sendWebhook("bk1");
    server.calcom.setStatus("bk1", "accepted");

    await sweepAfter(5 * minute);

    expect(server.monei.listCalls("link")).toHaveLength(1);
  });

  it.each([
    ["live", ["link_not_sent"]],
    ["test", []],
  ] as const)("reports a booker without a link for 15 minutes on a %s connection as %j", async (mode, alerts) => {
    const { request } = await seedMerchant({ mode });
    for (let count = 0; count < 5; count += 1) server.monei.failNext("create", 503);

    await request("bk1");
    await sweepAfter(5 * minute);
    expect(listLogs("critical")).toEqual([]);
    await sweepAfter(10 * minute);
    await sweepAfter(20 * minute);

    expect(listLogs("critical")).toEqual(alerts);
  });

  // Cal.com gives up after 20 s, sends the webhook 4 times and drops it.
  it("answers the webhook in its time when the APIs are slow, and the sweep sends the link", async () => {
    const { add, sendWebhook } = await seedMerchant();
    add("bk1");
    server.calcom.delayNext("read", 600);
    server.monei.delayNext("create", 1_200);
    const startedAt = performance.now();

    await sendWebhook("bk1", { budgetMs: 2_500 });

    expect(performance.now() - startedAt).toBeLessThan(2_500);
    expect(server.monei.listCalls("link")).toEqual([]);
    await sweepAfter(5 * minute);
    expect(server.monei.listCalls("link")).toHaveLength(1);
  });

  // A booking stuck on a payment that nobody can pay.
  it("makes a new payment when the answer to the first one got lost", async () => {
    const { request, getBooking, getPayment } = await seedMerchant();
    server.monei.failNext("create", "no answer", { isDone: true });

    await request("bk1");
    expect(await getPayment("pay-1")).toBeUndefined();
    await sweepAfter(5 * minute);

    expect(await getBooking("bk1")).toMatchObject({ paymentId: "pay-2" });
    expect(server.monei.listCalls("link")).toEqual(["pay-2"]);
  });

  // The connection no longer reads the account of that payment.
  it("ends a payment that was made with a key that changed at the same moment", async () => {
    const { connectionId, request, getBooking, getPayment } = await seedMerchant();
    server.monei.interruptWith(async (step) => {
      if (step === "create") await patchConnection(connectionId, { moneiAccountId: "acct-other" });
    });

    await request("bk1");

    expect(server.monei.get("pay-1").status).toBe("CANCELED");
    expect(await getPayment("pay-1")).toBeUndefined();
    expect((await getBooking("bk1"))?.paymentId).toBeUndefined();
    expect(server.monei.listCalls("link")).toEqual([]);
  });

  // The cancel would wait for the deadline.
  it("reads a cancel that comes while the link is sent", async () => {
    const { request, getBooking, sendWebhook } = await seedMerchant();
    server.monei.interruptWith(async (step) => {
      if (step !== "link") return;
      server.calcom.setStatus("bk1", "cancelled");
      await sendWebhook("bk1", { isCancel: true });
    });

    await request("bk1");
    await sweepAfter(5 * minute);

    expect(await getBooking("bk1")).toMatchObject({ state: "closed_unpaid" });
  });

  it("sends no second link when a webhook comes while the first one is sent", async () => {
    const { request, sendWebhook, getBooking } = await seedMerchant();
    server.monei.interruptWith(async (step) => {
      if (step === "link") await sendWebhook("bk1");
    });

    await request("bk1");
    await sweepAfter(5 * minute);

    expect(server.monei.listCalls("link")).toEqual(["pay-1"]);
    expect(await getBooking("bk1")).toMatchObject({ state: "pending", attempts: 0 });
  });
});

describe("row 24: the mail limits", () => {
  const bookFor = (email: string) => ({ attendees: [{ email, timeZone: "Europe/Madrid", language: "en" }] });

  // Too many mails to one address, which can belong to someone who never booked.
  it("declines the 21st booking of one address in a day, on this connection only", async () => {
    const first = await seedMerchant({ mode: "live" });
    const second = await seedMerchant({ mode: "live" });
    const addresses = ["ana@example.com", "Ana+1@example.com", "ana+2@example.com", "ANA@example.com", "ana@Example.com"];
    for (let count = 0; count < 20; count += 1) await first.request(`bk${count}`, bookFor(addresses[count % 5]!));
    expect(server.monei.listCalls("link")).toHaveLength(20);

    await first.request("bk21", bookFor("ana+6@example.com"));

    expect(await first.getBooking("bk21")).toMatchObject({ state: "closed_unpaid" });
    expect((await first.getBooking("bk21"))?.paymentId).toBeUndefined();
    expect(server.calcom.getBodies("decline")).toEqual([
      { reason: "No more payment links can be sent today. Book again tomorrow." },
    ]);
    expect(server.monei.listCalls("create")).toHaveLength(20);
    expect(listLogs("critical")).toEqual([]);

    await second.request("bkOther", bookFor("ana@example.com"));
    expect(server.monei.listCalls("link")).toHaveLength(21);
    await sweepAfter(24 * hour);
    await first.request("bkTomorrow", bookFor("ana@example.com"));
    expect(server.monei.listCalls("link")).toHaveLength(22);
  });

  // A test link goes to the merchant, who tries more than 20 times.
  it("sends the 21st link of one address on a test connection", async () => {
    const { request } = await seedMerchant();

    for (let count = 1; count <= 21; count += 1) await request(`bk${count}`);

    expect(server.monei.listCalls("link")).toHaveLength(21);
  });

  // A booking declined with a payment that can still be paid, or an alarm for each booker.
  it("sends 100 links a day, repeats a lost one, and reports the limit once", async () => {
    const { connectionId, request, getBooking } = await seedMerchant();
    await request("bk1");
    await patchRow(connectionId, "MAIL#2027-02-01", { count: 99 });
    server.monei.failNext("link", "no answer");
    await request("bk100");

    await request("bk101");
    await request("bk102");
    await sweepAfter(5 * minute);

    expect(await readMailCount(connectionId, "2027-02-01")).toBe(100);
    expect(server.monei.listCalls("link")).toEqual(["pay-1", "pay-2", "pay-2"]);
    expect(await getBooking("bk100")).toMatchObject({ state: "pending", paymentId: "pay-2" });
    expect(await getBooking("bk101")).toMatchObject({ state: "closed_unpaid" });
    expect(await getBooking("bk102")).toMatchObject({ state: "closed_unpaid" });
    expect(listLogs("critical")).toEqual(["mail_limit_reached"]);
  });

  it("keeps a booking over the limit that the host accepts at the same moment", async () => {
    const { connectionId, request, getBooking } = await seedMerchant();
    await request("bk1");
    await patchRow(connectionId, "MAIL#2027-02-01", { count: 100 });
    server.calcom.interruptWith((step, uid) => {
      if (step === "decline") server.calcom.setStatus(uid, "accepted");
    });

    await request("bk2");

    expect(await getBooking("bk2")).toMatchObject({ state: "confirmed_unpaid" });
  });
});

describe("rows 3, 8 and 9: a paid booking", () => {
  it("confirms the booking when the payment succeeds, with a next read before the start", async () => {
    const { request, pay, getBooking, getPayment } = await seedMerchant();
    await request("bk1");

    expect(await pay("pay-1")).toBe("accepted");

    expect(server.calcom.listCalls("confirm")).toEqual(["bk1"]);
    const row = await getBooking("bk1");
    // 2027-02-02 09:00 UTC, one day later.
    expect(row).toMatchObject({ state: "confirmed", checkSK: "0001801558800000#BK#bk1" });
    expect(row?.duePK).toBeUndefined();
    expect((await getPayment("pay-1"))?.duePK).toBeUndefined();
  });

  // Else the booking stays unconfirmed until the deadline, and is declined then.
  it("confirms in the next sweep when the callback meets a held lock", async () => {
    const { request, holdChain, pay, getBooking } = await seedMerchant();
    await request("bk1");
    await holdChain("bk1", async () => {
      expect(await pay("pay-1")).toBe("accepted");
    });
    expect(await getBooking("bk1")).toMatchObject({ state: "pending" });

    await sweepAfter(5 * minute);

    expect(await getBooking("bk1")).toMatchObject({ state: "confirmed" });
  });

  // The callback itself got lost: only the row's own time is left.
  it.each(["SUCCEEDED", "PARTIALLY_REFUNDED", "PAID_OUT"])(
    "confirms at the deadline a booking whose payment reads %s",
    async (status) => {
      const { request, getBooking } = await seedMerchant();
      await request("bk1");
      server.monei.change("pay-1", { status });

      await sweepAfter(2 * hour);

      expect(await getBooking("bk1")).toMatchObject({ state: "confirmed" });
      expect(server.calcom.listCalls("decline")).toEqual([]);
      expect(server.monei.listCalls("refund")).toEqual([]);
    },
  );

  // A paid, confirmed booking is refunded, or confirmed twice.
  it("confirms once when callbacks and the sweep come together", async () => {
    const { request, pay, sendCallback, getBooking } = await seedMerchant();
    await request("bk1");

    await Promise.all([pay("pay-1"), sendCallback("pay-1"), sweepAfter(0)]);
    await sendCallback("pay-1");
    await sweepAfter(5 * minute);

    expect(await getBooking("bk1")).toMatchObject({ state: "confirmed" });
    expect(server.calcom.listCalls("confirm")).toEqual(["bk1"]);
    expect(server.monei.listCalls("refund")).toEqual([]);
  });

  it.each([
    ["Cal.com says that it is confirmed already", 400, "accepted"],
    ["the answer of the confirm got lost", "no answer", "pending"],
  ] as const)("ends confirmed when %s", async (_case, answer, status) => {
    const { request, pay, getBooking } = await seedMerchant();
    await request("bk1");
    server.calcom.interruptWith((step, uid) => {
      if (step === "confirm" && status === "accepted") server.calcom.setStatus(uid, "accepted");
    });
    server.calcom.failNext("confirm", answer, { isDone: true });

    await pay("pay-1");
    await sweepAfter(5 * minute);

    expect(await getBooking("bk1")).toMatchObject({ state: "confirmed" });
    expect(server.calcom.listCalls("confirm")).toEqual(["bk1"]);
  });

  // Money kept for a cancelled booking.
  it("refunds, with an alarm, a booking that reads cancelled right after our confirm", async () => {
    const { request, pay, getBooking } = await seedMerchant({ refundHoursBefore: undefined });
    await request("bk1");
    server.calcom.interruptWith((step, uid) => {
      const isReadBack = step === "read" && server.calcom.listCalls("confirm").length > 0;
      if (isReadBack) server.calcom.setStatus(uid, "cancelled");
    });

    await pay("pay-1");

    expect(await getBooking("bk1")).toMatchObject({ state: "cancelled_refunded" });
    expect(server.monei.get("pay-1").status).toBe("REFUNDED");
    expect(listLogs("critical")).toEqual(["confirmed_booking_cancelled"]);
  });

  it("does not confirm a booking that the host accepted before the payment", async () => {
    const { request, pay, getBooking } = await seedMerchant();
    await request("bk1");
    server.calcom.setStatus("bk1", "accepted");

    await pay("pay-1");

    expect(await getBooking("bk1")).toMatchObject({ state: "confirmed" });
    expect(server.calcom.listCalls("confirm")).toEqual([]);
  });

  // The merchant gave the money back in the dashboard: nobody pays for this slot.
  it("declines at the deadline a booking whose payment was refunded before the confirm", async () => {
    const { request, pay, getBooking } = await seedMerchant();
    await request("bk1");
    server.calcom.failNext("confirm", 503);
    await pay("pay-1");
    server.monei.change("pay-1", { status: "REFUNDED", refundedAmount: 5000 });

    await sweepAfter(5 * minute);
    expect(server.calcom.listCalls("confirm")).toEqual(["bk1"]);
    await sweepAfter(2 * hour);

    expect(await getBooking("bk1")).toMatchObject({ state: "closed_unpaid" });
    expect(server.calcom.listCalls("decline")).toEqual(["bk1"]);
  });
});

describe("rows 5, 6, 7, 15 and 17: an unpaid booking", () => {
  // Our decline would turn the booker's cancel into a rejection by the host.
  it("closes a booking that the booker cancelled, and nobody can pay it any more", async () => {
    const { request, sendWebhook, getBooking } = await seedMerchant();
    await request("bk1");
    server.calcom.setStatus("bk1", "cancelled");

    await sendWebhook("bk1", { isCancel: true });

    const row = await getBooking("bk1");
    expect(row).toMatchObject({ state: "closed_unpaid" });
    expect(row).not.toHaveProperty("duePK");
    expect(row).not.toHaveProperty("checkPK");
    expect(server.monei.get("pay-1").status).toBe("CANCELED");
    expect(server.calcom.listCalls("decline")).toEqual([]);
  });

  it("does not decline a booking that is cancelled just before our decline", async () => {
    const { request, getBooking } = await seedMerchant();
    await request("bk1");
    server.monei.interruptWith((step) => {
      if (step === "cancel") server.calcom.setStatus("bk1", "cancelled");
    });

    await sweepAfter(2 * hour);

    expect(await getBooking("bk1")).toMatchObject({ state: "closed_unpaid" });
    expect(server.calcom.listCalls("decline")).toEqual([]);
  });

  // A slot held for good.
  it.each<[string, "pending" | "awaiting_host", Record<string, unknown>]>([
    ["", "pending", {}],
    [" on a disconnected connection", "pending", { disconnectedAt: 1_801_474_200_000 }],
    [" that Cal.com calls awaiting_host", "awaiting_host", {}],
  ])("declines an unpaid booking at the deadline%s", async (_case, status, connection) => {
    const { connectionId, request, getBooking } = await seedMerchant();
    await request("bk1");
    server.calcom.setStatus("bk1", status);
    await patchConnection(connectionId, { status: "active", ...connection });

    await sweepAfter(2 * hour - minute);
    expect(server.calcom.listCalls("decline")).toEqual([]);
    await sweepAfter(minute);

    expect(server.calcom.getBodies("decline")).toEqual([{ reason: "No hemos recibido el pago a tiempo." }]);
    expect(server.monei.get("pay-1").status).toBe("CANCELED");
    expect(await getBooking("bk1")).toMatchObject({ state: "closed_unpaid" });
  });

  // A booker who reads that they did not pay, and never got a link.
  it("tells the booker when no link could be sent until the deadline", async () => {
    const { request, getBooking } = await seedMerchant();
    server.monei.failEvery("link", 400);

    await request("bk1");
    await sweepAfter(5 * minute);
    await sweepAfter(2 * hour);

    expect(server.calcom.getBodies("decline")).toEqual([
      { reason: "No hemos podido enviarte el enlace de pago. Contacta con quien ofrece la cita." },
    ]);
    expect(await getBooking("bk1")).toMatchObject({ state: "closed_unpaid" });
  });

  // A paid booking closed as unpaid, with the money kept.
  it.each([
    ["the callback did not come yet", false],
    ["MONEI refuses our cancel because the booker just paid", true],
  ])("refunds a cancelled booking that was paid while %s", async (_case, isPaidDuringCancel) => {
    const { request, sendWebhook, getBooking } = await seedMerchant({ refundHoursBefore: undefined });
    await request("bk1");
    server.calcom.setStatus("bk1", "cancelled");
    if (isPaidDuringCancel) {
      server.monei.interruptWith((step, id) => {
        if (step === "cancel") server.monei.change(id, { status: "SUCCEEDED" });
      });
    } else {
      server.monei.change("pay-1", { status: "SUCCEEDED" });
    }

    await sendWebhook("bk1", { isCancel: true });

    expect(await getBooking("bk1")).toMatchObject({ state: "cancelled_refunded" });
    expect(server.monei.get("pay-1").status).toBe("REFUNDED");
    expect(server.calcom.listCalls("confirm")).toEqual([]);
  });

  // The booker paid in the last second.
  it("confirms at the deadline when MONEI refuses our cancel because of a payment", async () => {
    const { request, getBooking } = await seedMerchant();
    await request("bk1");
    server.monei.interruptWith((step, id) => {
      if (step === "cancel") server.monei.change(id, { status: "SUCCEEDED" });
    });

    await sweepAfter(2 * hour);

    expect(await getBooking("bk1")).toMatchObject({ state: "confirmed" });
    expect(server.calcom.listCalls("decline")).toEqual([]);
  });

  // A booker who paid loses the booking.
  it("does not decline when the payment succeeds at our cancel and MONEI does not return it once", async () => {
    const { request, getBooking } = await seedMerchant();
    await request("bk1");
    server.monei.interruptWith((step, id) => {
      if (step !== "cancel") return;
      server.monei.change(id, { status: "SUCCEEDED" });
      server.monei.failNext("read", 404);
    });

    await sweepAfter(2 * hour);
    await sweepAfter(5 * minute);

    expect(await getBooking("bk1")).toMatchObject({ state: "confirmed" });
    expect(server.calcom.listCalls("decline")).toEqual([]);
  });

  it("refunds a payment that succeeds while we decline", async () => {
    const { request, pay, getBooking, getPayment } = await seedMerchant();
    await request("bk1");
    server.calcom.interruptWith(async (step) => {
      if (step === "decline") await pay("pay-1");
    });

    await sweepAfter(2 * hour);
    await sweepAfter(5 * minute);

    expect(await getBooking("bk1")).toMatchObject({ state: "closed_unpaid" });
    expect(await getPayment("pay-1")).toMatchObject({ refund: "refunded" });
    expect(server.monei.listCalls("refund")).toEqual(["pay-1"]);
  });

  // Declined, or closed, while the bank still works on the payment.
  it.each(["pending", "cancelled", "accepted"] as const)(
    "leaves a %s booking open while its payment is being processed",
    async (status) => {
      const { request, pay, getBooking } = await seedMerchant();
      await request("bk1");
      server.calcom.setStatus("bk1", status);
      server.monei.interruptWith((step, id) => {
        if (step === "cancel") server.monei.change(id, { status: "PENDING_PROCESSING" });
      });
      if (status === "accepted") server.monei.change("pay-1", { status: "PENDING_PROCESSING" });

      await sweepAfter(2 * hour);

      // 2027-02-01 11:05 UTC: the first back-off.
      expect(await getBooking("bk1")).toMatchObject({ state: "pending", dueSK: "0001801479900000#BK#bk1" });
      expect(server.calcom.listCalls("decline")).toEqual([]);
      await pay("pay-1");
      expect((await getBooking("bk1"))?.state).toBe(status === "cancelled" ? "cancelled_refunded" : "confirmed");
    },
  );

  // A refund, or a decline, of a booking that the host accepted and the booker paid.
  it("keeps a booking that the host accepted unpaid, and confirms it when the money comes", async () => {
    const { request, pay, getBooking } = await seedMerchant();
    await request("bk1");
    server.calcom.interruptWith((step, uid) => {
      if (step === "decline") server.calcom.setStatus(uid, "accepted");
    });
    await sweepAfter(2 * hour);
    expect(await getBooking("bk1")).toMatchObject({ state: "confirmed_unpaid" });

    await pay("pay-1");

    const row = await getBooking("bk1");
    expect(row).toMatchObject({ state: "confirmed" });
    expect(row).toHaveProperty("checkPK");
    expect(server.monei.listCalls("refund")).toEqual([]);
  });

  it("refunds a booking that was accepted unpaid, then paid and cancelled before we read it", async () => {
    const { request, sendWebhook, getBooking } = await seedMerchant();
    await request("bk1");
    server.calcom.setStatus("bk1", "accepted");
    await sweepAfter(2 * hour);
    server.monei.change("pay-1", { status: "SUCCEEDED" });
    server.calcom.setStatus("bk1", "cancelled");

    await sendWebhook("bk1", { isCancel: true });

    expect(await getBooking("bk1")).toMatchObject({ state: "cancelled_refunded" });
    expect(server.monei.get("pay-1").status).toBe("REFUNDED");
  });

  // A refund call for money that nobody paid ends as a failed refund.
  it("closes a booking that was accepted unpaid and then cancelled, with no refund", async () => {
    const { request, sendWebhook, getBooking } = await seedMerchant();
    await request("bk1");
    server.calcom.setStatus("bk1", "accepted");
    await sweepAfter(2 * hour);
    expect(await getBooking("bk1")).toMatchObject({ state: "confirmed_unpaid" });
    server.calcom.setStatus("bk1", "cancelled");

    await sendWebhook("bk1", { isCancel: true });

    expect(await getBooking("bk1")).toMatchObject({ state: "closed_unpaid" });
    expect(server.monei.listCalls("refund")).toEqual([]);
  });
});

describe("rows 11 to 14: a cancelled booking that was paid", () => {
  /** A confirmed booking, whose refund rule ends on 2027-02-28 10:00 UTC. */
  async function seedConfirmed(changes: Parameters<typeof seedMerchant>[0] = {}) {
    const merchant = await seedMerchant(changes);
    await merchant.request("bk1");
    await merchant.pay("pay-1");
    return merchant;
  }

  // A confirm would revive a cancelled booking.
  it.each(["cancelled", "rejected"] as const)("refunds and never confirms a %s booking whose payment comes in", async (status) => {
    const { request, pay, getBooking, getPayment } = await seedMerchant({ refundHoursBefore: undefined });
    await request("bk1");
    server.calcom.setStatus("bk1", status);

    await pay("pay-1");

    expect(await getBooking("bk1")).toMatchObject({ state: "cancelled_refunded" });
    const payment = await getPayment("pay-1");
    expect(payment).toMatchObject({ refund: "refunded" });
    expect(payment).not.toHaveProperty("duePK");
    expect(server.monei.getBodies("refund")).toEqual([{ amount: 5000, refundReason: "requested_by_customer" }]);
    expect(server.calcom.listCalls("confirm")).toEqual([]);
  });

  // Only the host can reject, so the booker gets the money back without a rule. A double refund is refused
  // by MONEI and would raise the alarm.
  it("refunds a booking that the host rejected, once for two webhooks", async () => {
    const { sendWebhook, getBooking } = await seedConfirmed({ refundHoursBefore: undefined });
    server.calcom.setStatus("bk1", "rejected");

    await Promise.all([sendWebhook("bk1", { isCancel: true }), sendWebhook("bk1", { isCancel: true })]);
    await sendWebhook("bk1", { isCancel: true });
    await sweepAfter(5 * minute);

    expect(await getBooking("bk1")).toMatchObject({ state: "cancelled_refunded" });
    expect(server.monei.listCalls("refund")).toEqual(["pay-1"]);
    expect(listLogs("critical")).toEqual([]);
  });

  it.each<[string, number | undefined, string, string]>([
    ["exactly 24 h before the start under a 24 h rule", 24, "2027-02-28T10:00:00.000Z", "cancelled_refunded"],
    ["one minute later", 24, "2027-02-28T10:01:00.000Z", "cancelled_kept"],
    ["a week before, without a rule", undefined, "2027-02-22T10:00:00.000Z", "cancelled_kept"],
    ["one minute before the start under a 0 h rule", 0, "2027-03-01T09:59:00.000Z", "cancelled_refunded"],
    // `cancelledByEmail` never decides: a host cancel follows the rule too.
    ["one hour before the start under a 24 h rule", 24, "2027-03-01T09:00:00.000Z", "cancelled_kept"],
  ])("decides about the money of a cancel %s", async (_case, refundHoursBefore, time, state) => {
    const { sendWebhook, getBooking } = await seedConfirmed({ refundHoursBefore });
    vi.setSystemTime(Date.parse(time));
    server.calcom.setStatus("bk1", "cancelled", { cancelledByEmail: "host@example.com" });

    await sendWebhook("bk1", { isCancel: true });

    const row = await getBooking("bk1");
    expect(row).toMatchObject({ state });
    expect(row).not.toHaveProperty("checkPK");
    expect(server.monei.listCalls("refund")).toHaveLength(state === "cancelled_refunded" ? 1 : 0);
  });

  // An in-time cancel must not lose its refund because we, Cal.com or a webhook were late.
  it.each<[string, { updatedAt: string | null; hasWebhook: boolean; state: string }]>([
    ["Cal.com's time is in time", { updatedAt: "2027-02-28T09:58:00.000Z", hasWebhook: false, state: "cancelled_refunded" }],
    ["only the webhook was in time", { updatedAt: "2027-02-28T10:03:00.000Z", hasWebhook: true, state: "cancelled_refunded" }],
    ["there is no time but the webhook's", { updatedAt: null, hasWebhook: true, state: "cancelled_refunded" }],
    ["nothing shows a time before our late read", { updatedAt: null, hasWebhook: false, state: "cancelled_kept" }],
  ])("uses the earliest cancel time when %s", async (_case, { updatedAt, hasWebhook, state }) => {
    const { holdChain, sendWebhook, getBooking } = await seedConfirmed();
    vi.setSystemTime(Date.UTC(2027, 1, 28, 9, 59));
    server.calcom.setStatus("bk1", "cancelled", { updatedAt });
    await holdChain("bk1", () => sendWebhook("bk1", { isCancel: hasWebhook }));

    await sweepAfter(5 * minute);

    expect(await getBooking("bk1")).toMatchObject({ state });
  });

  it("keeps the first cancel time when Cal.com moves its own", async () => {
    const { sendWebhook, getBooking } = await seedConfirmed();
    vi.setSystemTime(Date.UTC(2027, 1, 28, 9, 59));
    server.calcom.setStatus("bk1", "cancelled");
    // A mark lands between our read and our write, so the first run writes no decision.
    let isMarked = false;
    server.calcom.interruptWith(async (step) => {
      if (step !== "read" || isMarked) return;
      isMarked = true;
      await sendWebhook("bk1");
    });
    await sendWebhook("bk1");
    expect(await getBooking("bk1")).toMatchObject({ state: "confirmed", cancelledAt: Date.UTC(2027, 1, 28, 9, 59) });
    server.calcom.setStatus("bk1", "cancelled", { updatedAt: "2027-02-28T10:04:00.000Z" });

    await sweepAfter(5 * minute);

    expect(await getBooking("bk1")).toMatchObject({ state: "cancelled_refunded" });
  });

  // The booker cancelled in time, and one read that crossed the webhook costs them the refund.
  it.each([
    ["before the start", 24, "2027-02-28T09:59:00.000Z"],
    ["when the start came before the next read", 0, "2027-03-01T09:59:30.000Z"],
  ])("uses the time of a cancel webhook that the first read did not show, %s", async (_case, refundHoursBefore, time) => {
    const { sendWebhook, getBooking } = await seedConfirmed({ refundHoursBefore });
    vi.setSystemTime(Date.parse(time));
    server.calcom.interruptWith((step) => {
      if (step === "read") vi.setSystemTime(Date.now() + 2 * minute);
    });
    await sendWebhook("bk1", { isCancel: true });
    server.calcom.interruptWith(undefined);
    expect(await getBooking("bk1")).toMatchObject({ state: "confirmed" });
    // Cal.com moved its own time past the cutoff.
    server.calcom.setStatus("bk1", "cancelled");

    await sweepAfter(hour);

    expect(await getBooking("bk1")).toMatchObject({ state: "cancelled_refunded" });
  });

  // An old webhook time would count a late cancel as an early one.
  it("forgets the time of a cancel webhook when the booking is still not cancelled an hour later", async () => {
    // Days before the start the next read comes a day later, and the refund rule ends on 2027-02-19 10:00 UTC.
    const { sendWebhook, getBooking } = await seedConfirmed({ refundHoursBefore: 240 });
    vi.setSystemTime(Date.UTC(2027, 1, 19, 8));
    await sendWebhook("bk1", { isCancel: true });
    await sweepAfter(hour);
    vi.setSystemTime(Date.UTC(2027, 1, 19, 10, 1));
    server.calcom.setStatus("bk1", "cancelled");

    await sendWebhook("bk1", { isCancel: true });

    expect(await getBooking("bk1")).toMatchObject({ state: "cancelled_kept" });
  });

  // A refund cannot be undone, and here the last thing that Cal.com showed was an accepted booking.
  it("does not refund for a cancel webhook that a read denied when the booking is gone later", async () => {
    const { sendWebhook, getBooking } = await seedConfirmed();
    await sendWebhook("bk1", { isCancel: true });
    server.calcom.failEvery("read", 404);

    await sendWebhook("bk1");
    for (const wait of [5, 10, 20, 40]) await sweepAfter(wait * minute);

    expect(await getBooking("bk1")).toMatchObject({ state: "confirmed" });
    expect(server.monei.listCalls("refund")).toEqual([]);
    expect(listLogs("critical")).toEqual(["paid_booking_gone"]);
  });

  it("keeps the refund rule of the day of the booking", async () => {
    const { setEventType, sendWebhook, getBooking } = await seedConfirmed();
    await setEventType({ refundHoursBefore: undefined });
    server.calcom.setStatus("bk1", "cancelled");

    await sendWebhook("bk1", { isCancel: true });

    expect(await getBooking("bk1")).toMatchObject({ state: "cancelled_refunded" });
  });

  // Our stale write would erase the mark, and no later read finds the cancel.
  it("does not lose a cancel that comes between the last read and its write", async () => {
    const { connectionId, getBooking } = await seedConfirmed({ refundHoursBefore: 0 });
    vi.setSystemTime(Date.UTC(2027, 2, 1, 9, 59));
    await sweepAfter(0);
    const client = table.getDocumentClient();
    const send = client.send.bind(client) as (command: unknown) => Promise<unknown>;
    let isMarked = false;
    vi.spyOn(client, "send").mockImplementation((async (command: unknown) => {
      // The first transaction after the start is the write of the last read.
      if (command instanceof TransactWriteCommand && !isMarked) {
        isMarked = true;
        server.calcom.setStatus("bk1", "cancelled", { updatedAt: "2027-03-01T09:59:30.000Z" });
        await server.ctx.bookings.markDue(connectionId, "bk1", { webhookAt: Date.now() });
      }
      return send(command);
    }) as typeof client.send);

    await sweepAfter(minute);
    expect(isMarked).toBe(true);
    await sweepAfter(5 * minute);

    expect(await getBooking("bk1")).toMatchObject({ state: "cancelled_refunded" });
  });

  it("refunds a booking that the first read after its start shows as rejected", async () => {
    const { getBooking } = await seedConfirmed();
    vi.setSystemTime(Date.UTC(2027, 2, 1, 9, 59));
    await sweepAfter(0);
    server.calcom.setStatus("bk1", "rejected");

    await sweepAfter(minute);

    expect(await getBooking("bk1")).toMatchObject({ state: "cancelled_refunded" });
  });

  // Else each past booking takes one of the 20 places of a sweep for good.
  it("reads a confirmed booking daily, hourly in the last 48 hours, and once after its start", async () => {
    const { getBooking } = await seedConfirmed();
    const reads: number[] = [];
    server.calcom.interruptWith((step) => {
      if (step === "read") reads.push(Date.now());
    });

    while (Date.now() < Date.UTC(2027, 1, 26, 9)) await sweepAfter(12 * hour);
    while (Date.now() < Date.UTC(2027, 1, 27, 10)) await sweepAfter(hour);
    // 25 days of 24 h from 2027-02-02 09:00 UTC, and one read at 48 h before the start.
    expect(reads).toHaveLength(27);
    while (Date.now() < Date.UTC(2027, 2, 1, 10)) await sweepAfter(hour);
    expect(reads).toHaveLength(27 + 48);
    await sweepAfter(24 * hour);

    expect(reads).toHaveLength(27 + 48);
    const row = await getBooking("bk1");
    expect(row).toMatchObject({ state: "confirmed" });
    expect(row).not.toHaveProperty("checkPK");
  });

  // The booker's money kept.
  it.each([
    ["", {}],
    [" on a disconnected connection", { disconnectedAt: 1_801_474_200_000 }],
  ])("finds a cancel whose webhook got lost%s", async (_case, connection) => {
    const { connectionId, getBooking } = await seedConfirmed();
    await patchConnection(connectionId, { status: "active", ...connection });
    server.calcom.setStatus("bk1", "cancelled");

    await sweepAfter(24 * hour);

    expect(await getBooking("bk1")).toMatchObject({ state: "cancelled_refunded" });
  });

  // A row that leaves both indexes never gets its refund, and a pending one is never declined.
  it("puts a row back on its time after a webhook that changed nothing", async () => {
    const { request, sendWebhook, getBooking } = await seedConfirmed();
    await request("bk2");

    await sendWebhook("bk1");
    await sendWebhook("bk2");

    const confirmed = await getBooking("bk1");
    expect(confirmed).toMatchObject({ checkSK: "0001801558800000#BK#bk1" });
    expect(confirmed).not.toHaveProperty("duePK");
    expect(await getBooking("bk2")).toMatchObject({ dueSK: "0001801479600000#BK#bk2" });
  });
});

describe("rows 19 to 22: payments that are not the current one", () => {
  // A double charge kept.
  it("refunds the replaced payment of a retry that succeeds all the same", async () => {
    const { request, visitRetry, pay, holdChain, getBooking, getPayment } = await seedMerchant();
    await request("bk1");
    server.monei.change("pay-1", { status: "EXPIRED" });
    expect(await visitRetry("bk1")).toEqual({ page: "pay", url: "https://secure.monei.com/payments/pay-2" });
    await pay("pay-2");
    expect(await getBooking("bk1")).toMatchObject({ state: "confirmed" });

    await holdChain("bk1", () => pay("pay-1"));
    await sweepAfter(5 * minute);

    expect(await getPayment("pay-1")).toMatchObject({ refund: "refunded" });
    expect(server.monei.listCalls("refund")).toEqual(["pay-1"]);
    expect(await getBooking("bk1")).toMatchObject({ state: "confirmed", paymentId: "pay-2" });
  });

  // MONEI takes one payment for an order: a refund would leave the booker with no way to pay.
  it("confirms with a replaced payment that succeeds before the new one is paid", async () => {
    const { request, visitRetry, pay, getBooking, getPayment } = await seedMerchant();
    await request("bk1");
    server.monei.change("pay-1", { status: "EXPIRED" });
    await visitRetry("bk1");

    await pay("pay-1");

    expect(await getBooking("bk1")).toMatchObject({ state: "confirmed", paymentId: "pay-1" });
    expect(server.monei.get("pay-2").status).toBe("CANCELED");
    expect(await getPayment("pay-2")).toHaveProperty("checkPK");
    expect(server.monei.listCalls("refund")).toEqual([]);
  });

  // A paid booking declined, because only the current payment was read at the deadline.
  it("confirms at the deadline with a replaced payment whose own row waits for its next try", async () => {
    const { request, visitRetry, pay, getBooking, getPayment } = await seedMerchant();
    await request("bk1");
    server.monei.change("pay-1", { status: "EXPIRED" });
    await visitRetry("bk1");
    vi.setSystemTime(Date.UTC(2027, 1, 1, 10, 58));
    server.monei.failNext("read", 503);
    await pay("pay-1");

    await sweepAfter(2 * minute);

    expect(await getBooking("bk1")).toMatchObject({ state: "confirmed", paymentId: "pay-1" });
    expect(server.monei.get("pay-2").status).toBe("CANCELED");
    expect(await getPayment("pay-1")).not.toHaveProperty("duePK");
    expect(server.calcom.listCalls("decline")).toEqual([]);
    expect(server.monei.listCalls("refund")).toEqual([]);
  });

  it.each([
    ["cannot be read", "SUCCEEDED", 503],
    ["is still being processed", "PENDING_PROCESSING", undefined],
  ])("does not decline at the deadline while a replaced payment %s", async (_case, status, answer) => {
    const { request, visitRetry, getBooking } = await seedMerchant();
    await request("bk1");
    server.monei.change("pay-1", { status: "EXPIRED" });
    vi.setSystemTime(Date.UTC(2027, 1, 1, 10, 30));
    await visitRetry("bk1");
    server.monei.change("pay-1", { status });
    server.monei.interruptWith((step, id) => {
      if (answer !== undefined && step === "read" && id === "pay-1") server.monei.failNext("read", answer);
    });

    await sweepAfter(30 * minute);
    expect(await getBooking("bk1")).toMatchObject({ state: "pending" });
    expect(server.calcom.listCalls("decline")).toEqual([]);
    server.monei.interruptWith(undefined);
    server.monei.change("pay-1", { status: "SUCCEEDED" });
    await sweepAfter(5 * minute);

    expect(await getBooking("bk1")).toMatchObject({ state: "confirmed", paymentId: "pay-1" });
    expect(server.monei.listCalls("refund")).toEqual([]);
  });

  // The slot of a booking held for good.
  it("declines after the deadline when the replaced payment is gone", async () => {
    const { request, visitRetry, getBooking } = await seedMerchant();
    await request("bk1");
    server.monei.change("pay-1", { status: "EXPIRED" });
    vi.setSystemTime(Date.UTC(2027, 1, 1, 10, 30));
    await visitRetry("bk1");
    server.monei.interruptWith((step, id) => {
      if (step === "read" && id === "pay-1") server.monei.failNext("read", 404);
    });

    for (const wait of [30, 30]) await sweepAfter(wait * minute);
    expect(await getBooking("bk1")).toMatchObject({ state: "pending" });
    for (const wait of [20, 40, 60]) await sweepAfter(wait * minute);

    expect(await getBooking("bk1")).toMatchObject({ state: "closed_unpaid" });
    expect(listLogs("critical")).toEqual(["payment_gone"]);
  });

  // The merchant keeps the booking and gives the money back.
  it("confirms an accepted booking with a replaced payment that succeeds after the deadline", async () => {
    const { request, visitRetry, pay, getBooking } = await seedMerchant();
    await request("bk1");
    server.monei.change("pay-1", { status: "EXPIRED" });
    await visitRetry("bk1");
    server.calcom.setStatus("bk1", "accepted");
    await sweepAfter(2 * hour);
    expect(await getBooking("bk1")).toMatchObject({ state: "confirmed_unpaid", paymentId: "pay-2" });

    await pay("pay-1");

    expect(await getBooking("bk1")).toMatchObject({ state: "confirmed", paymentId: "pay-1" });
    expect(server.monei.listCalls("refund")).toEqual([]);
  });

  // The last read of a replaced payment must still come: it can be paid after the decline.
  it("declines at the deadline when the replaced payment ended too, and reads it once more later", async () => {
    const { request, visitRetry, getBooking, getPayment } = await seedMerchant();
    await request("bk1");
    server.monei.change("pay-1", { status: "EXPIRED" });
    vi.setSystemTime(Date.UTC(2027, 1, 1, 10, 30));
    await visitRetry("bk1");

    await sweepAfter(30 * minute);
    expect(await getBooking("bk1")).toMatchObject({ state: "closed_unpaid" });
    expect(await getPayment("pay-1")).toMatchObject({ checkSK: "0001801481400000#PAY#pay-1" });
    server.monei.change("pay-1", { status: "SUCCEEDED" });
    await sweepAfter(30 * minute);

    expect(server.monei.get("pay-1").status).toBe("REFUNDED");
  });

  it("refunds a late replaced payment when the new one was paid a moment before", async () => {
    const { request, visitRetry, pay, getBooking } = await seedMerchant();
    await request("bk1");
    server.monei.change("pay-1", { status: "EXPIRED" });
    await visitRetry("bk1");
    server.monei.change("pay-2", { status: "SUCCEEDED" });

    await pay("pay-1");
    await sweepAfter(2 * hour);

    expect(await getBooking("bk1")).toMatchObject({ state: "confirmed", paymentId: "pay-2" });
    expect(server.monei.listCalls("refund")).toEqual(["pay-1"]);
  });

  // The money of a booking that nobody can use.
  it("refunds a payment that ends after its accepted booking was cancelled", async () => {
    const { request, pay, sendWebhook, getBooking } = await seedMerchant({ refundHoursBefore: undefined });
    await request("bk1");
    server.calcom.setStatus("bk1", "accepted");
    await sweepAfter(2 * hour);
    expect(await getBooking("bk1")).toMatchObject({ state: "confirmed_unpaid" });
    server.monei.change("pay-1", { status: "PENDING_PROCESSING" });
    server.calcom.setStatus("bk1", "cancelled");
    await sendWebhook("bk1", { isCancel: true });

    await pay("pay-1");

    expect(await getBooking("bk1")).toMatchObject({ state: "cancelled_refunded" });
    expect(server.monei.get("pay-1").status).toBe("REFUNDED");
  });

  // Nobody can say where the money of the booker is.
  it("reports once a replaced payment that is in progress for over an hour", async () => {
    const { request, visitRetry, pay } = await seedMerchant();
    await request("bk1");
    server.monei.change("pay-1", { status: "EXPIRED" });
    await visitRetry("bk1");
    await pay("pay-2");
    server.monei.change("pay-1", { status: "PENDING_PROCESSING" });

    for (const wait of [60, 5, 10, 20]) await sweepAfter(wait * minute);
    expect(listLogs("critical")).toEqual([]);
    for (const wait of [40, 60]) await sweepAfter(wait * minute);

    expect(listLogs("critical")).toEqual(["payment_not_settled"]);
  });

  // A declined booking revived, or its money kept.
  it("refunds a late payment of a declined booking", async () => {
    const { request, pay, getBooking } = await seedMerchant();
    await request("bk1");
    await sweepAfter(2 * hour);

    await pay("pay-1");

    expect(server.monei.get("pay-1").status).toBe("REFUNDED");
    expect(await getBooking("bk1")).toMatchObject({ state: "closed_unpaid" });
    expect(server.calcom.listCalls("confirm")).toEqual([]);
  });

  it("finds the late payment of a declined booking whose callback got lost", async () => {
    const { request, getBooking } = await seedMerchant();
    await request("bk1");
    await sweepAfter(2 * hour);
    expect(await getBooking("bk1")).toMatchObject({ state: "closed_unpaid" });
    server.monei.change("pay-1", { status: "SUCCEEDED" });

    await sweepAfter(hour);

    expect(server.monei.get("pay-1").status).toBe("REFUNDED");
  });

  // A false alarm, and a row that is read for good and stops the purge.
  it("gives a last read up without an alarm when the merchant left and took the MONEI key away", async () => {
    const { connectionId, request, getPayment } = await seedMerchant();
    await request("bk1");
    await patchConnection(connectionId, { disconnectedAt: Date.now() });
    await sweepAfter(2 * hour);
    server.monei.failEvery("read", 401);

    for (const wait of [60, 5, 10, 20]) await sweepAfter(wait * minute);
    expect(await getPayment("pay-1")).toHaveProperty("checkPK");
    await sweepAfter(40 * minute);

    const row = await getPayment("pay-1");
    expect(row).not.toHaveProperty("checkPK");
    expect(row).not.toHaveProperty("duePK");
    expect(listLogs("critical")).toEqual([]);
  });

  // The money of a declined booking, kept.
  it.each<[string, boolean, number[]]>([
    ["of a connected merchant, who can store a new key", false, [401, 401, 401, 401, 401, 401]],
    ["with another failure between the refusals of the key", true, [401, 401, 401, 401, 503, 401]],
  ])("does not give up a last read %s", async (_case, hasLeft, failures) => {
    const { connectionId, request } = await seedMerchant();
    await request("bk1");
    if (hasLeft) await patchConnection(connectionId, { disconnectedAt: Date.now() });
    await sweepAfter(2 * hour);
    server.monei.change("pay-1", { status: "SUCCEEDED" });
    for (const status of failures) server.monei.failNext("read", status);

    for (const wait of [60, 5, 10, 20, 40, 60]) await sweepAfter(wait * minute);
    expect(server.monei.get("pay-1").status).toBe("SUCCEEDED");
    await sweepAfter(hour);

    expect(server.monei.get("pay-1").status).toBe("REFUNDED");
  });

  // Money that we may owe, and nobody knows.
  it("reports a late payment with a callback when the merchant left and took the MONEI key away", async () => {
    const { connectionId, request, pay, getPayment } = await seedMerchant();
    await request("bk1");
    await patchConnection(connectionId, { disconnectedAt: Date.now() });
    await sweepAfter(2 * hour);
    server.monei.failEvery("read", 401);

    await pay("pay-1");
    for (const wait of [5, 10, 20, 40, 60, 60]) await sweepAfter(wait * minute);

    expect(listLogs("critical")).toEqual(["payment_not_settled"]);
    expect(await getPayment("pay-1")).toHaveProperty("duePK");
  });

  // The paid booking is declined, and its money kept.
  it("keeps the last read of a replaced payment while its booking waits for the money", async () => {
    const { connectionId, calcomUserId, request, visitRetry, getBooking } = await seedMerchant();
    await request("bk1");
    server.monei.change("pay-1", { status: "EXPIRED" });
    await visitRetry("bk1");
    await patchConnection(connectionId, { disconnectedAt: Date.now() });
    server.monei.failEvery("read", 401);
    for (const wait of [60, 5, 10, 20, 40, 60]) await sweepAfter(wait * minute);
    server.monei.change("pay-1", { status: "SUCCEEDED" });
    server.monei.endOutages();
    await seedSignIn(calcomUserId);

    await sweepAfter(hour);

    expect(await getBooking("bk1")).toMatchObject({ state: "confirmed", paymentId: "pay-1" });
    expect(server.calcom.listCalls("decline")).toEqual([]);
  });

  // The callback told of this money, and nobody looks at it again.
  it("does not give up a payment that was in progress when the key was taken away", async () => {
    const { connectionId, request, sendCallback } = await seedMerchant();
    await request("bk1");
    await patchConnection(connectionId, { disconnectedAt: Date.now() });
    await sweepAfter(2 * hour);
    server.monei.change("pay-1", { status: "PENDING_PROCESSING" });
    await sendCallback("pay-1");
    server.monei.failEvery("read", 401);
    for (const wait of [5, 10, 20, 40, 60, 60]) await sweepAfter(wait * minute);
    expect(listLogs("critical")).toEqual(["payment_not_settled"]);
    server.monei.change("pay-1", { status: "SUCCEEDED" });
    server.monei.endOutages();

    await sweepAfter(hour);

    expect(server.monei.get("pay-1").status).toBe("REFUNDED");
  });

  // The merchant is back with a new key, and the money of a declined booking is kept.
  it("does not give up a last read when the merchant signs in during it", async () => {
    const { connectionId, calcomUserId, request } = await seedMerchant();
    await request("bk1");
    await patchConnection(connectionId, { disconnectedAt: Date.now() });
    await sweepAfter(2 * hour);
    server.monei.change("pay-1", { status: "SUCCEEDED" });
    for (let count = 0; count < 5; count += 1) server.monei.failNext("read", 401);
    for (const wait of [60, 5, 10, 20]) await sweepAfter(wait * minute);
    server.monei.interruptWith(async () => {
      server.monei.interruptWith(undefined);
      await seedSignIn(calcomUserId);
    });
    await sweepAfter(40 * minute);
    expect(server.monei.get("pay-1").status).toBe("SUCCEEDED");

    await sweepAfter(5 * minute);

    expect(server.monei.get("pay-1").status).toBe("REFUNDED");
  });

  it("finds the late payment of a booking that started accepted and unpaid", async () => {
    const { request, getBooking } = await seedMerchant();
    await request("bk1", { start: "2027-02-01T12:00:00.000Z" });
    server.calcom.setStatus("bk1", "accepted");
    await sweepAfter(3 * hour);
    expect(await getBooking("bk1")).toMatchObject({ state: "confirmed_unpaid" });
    server.monei.change("pay-1", { status: "SUCCEEDED" });

    await sweepAfter(hour);

    expect(await getBooking("bk1")).toMatchObject({ state: "confirmed" });
    expect(server.monei.listCalls("refund")).toEqual([]);
  });

  // The booker paid twice, one read found nothing, and nobody looks at the first payment again.
  it("refunds a replaced payment that succeeds and that MONEI does not return once", async () => {
    const { request, visitRetry, pay } = await seedMerchant();
    await request("bk1");
    server.monei.change("pay-1", { status: "EXPIRED" });
    await visitRetry("bk1");
    await pay("pay-2");
    server.monei.failNext("read", 404);

    await pay("pay-1");
    await sweepAfter(5 * minute);

    expect(server.monei.get("pay-1").status).toBe("REFUNDED");
    expect(server.monei.get("pay-2").status).toBe("SUCCEEDED");
    expect(listLogs("critical")).toEqual([]);
  });

  // Money that we may owe, and nobody knows; or a row that is read for good and stops the purge.
  it("reports once a late payment that MONEI does not return for an hour, and leaves it", async () => {
    const { request, pay, getPayment } = await seedMerchant();
    await request("bk1");
    await sweepAfter(2 * hour);
    server.monei.failEvery("read", 404);

    await pay("pay-1");
    for (const wait of [5, 10, 20]) await sweepAfter(wait * minute);
    expect(listLogs("critical")).toEqual([]);
    for (const wait of [40, 60, 60]) await sweepAfter(wait * minute);

    expect(listLogs("critical")).toEqual(["payment_gone"]);
    const row = await getPayment("pay-1");
    expect(row).not.toHaveProperty("duePK");
    expect(row).not.toHaveProperty("checkPK");
  });

  // The rule lets the merchant keep this money.
  it("does not refund a kept payment when its callback comes again", async () => {
    const { request, pay, sendWebhook, sendCallback, getBooking, getPayment } = await seedMerchant({
      refundHoursBefore: undefined,
    });
    await request("bk1");
    await pay("pay-1");
    server.calcom.setStatus("bk1", "cancelled");
    await sendWebhook("bk1", { isCancel: true });

    await sendCallback("pay-1");

    expect(await getBooking("bk1")).toMatchObject({ state: "cancelled_kept" });
    expect(await getPayment("pay-1")).not.toHaveProperty("duePK");
    expect(server.monei.listCalls("refund")).toEqual([]);
  });

  // The merchant could never change the MONEI account, and the connection would never be purged.
  it("leaves a kept payment that the merchant refunded later", async () => {
    const { request, pay, sendWebhook, sendCallback, getPayment } = await seedMerchant({ refundHoursBefore: undefined });
    await request("bk1");
    await pay("pay-1");
    server.calcom.setStatus("bk1", "cancelled");
    await sendWebhook("bk1", { isCancel: true });
    server.monei.change("pay-1", { status: "REFUNDED", refundedAmount: 5000 });

    await sendCallback("pay-1");

    const row = await getPayment("pay-1");
    expect(row).not.toHaveProperty("duePK");
    expect(row).not.toHaveProperty("checkPK");
    expect(server.monei.listCalls("refund")).toEqual([]);
  });

  // Failed attempts would fill the 20 places of each sweep, and nothing would be declined or refunded.
  it("clears 25 failed attempts in two sweeps, and declines the booking behind them", async () => {
    const { request, sendCallback, holdChain, getBooking } = await seedMerchant();
    for (let count = 1; count <= 25; count += 1) {
      const uid = `bk${count}`;
      await request(uid, { attendees: [{ email: `${uid}@example.com`, timeZone: "Europe/Madrid", language: "es" }] });
    }
    await request("bkLast", { start: "2027-02-01T10:00:00.000Z" });
    for (let count = 1; count <= 25; count += 1) {
      server.monei.change(`pay-${count}`, { status: count % 2 === 0 ? "FAILED" : "EXPIRED" });
      await holdChain(`bk${count}`, () => sendCallback(`pay-${count}`));
    }

    await sweepAfter(hour);
    await sweepAfter(5 * minute);

    expect(await getBooking("bkLast")).toMatchObject({ state: "closed_unpaid" });
    const rows = await Promise.all(Array.from({ length: 25 }, (_, index) => getBooking(`bk${index + 1}`)));
    expect(rows.every((row) => row?.state === "pending")).toBe(true);
    const { listDue } = server.ctx.workLists;
    expect(await listDue((await getBooking("bk1"))?.connectionId ?? "", Date.now(), 30)).toEqual([]);
  });

  // The callback of a late success got lost. The key must not change before that last read.
  it.each([
    ["ended", "EXPIRED"],
    ["is still being processed", "PENDING_PROCESSING"],
  ])("finds the late success of a replaced payment that %s in its last read", async (_case, status) => {
    const { connectionId, request, visitRetry, pay, getPayment } = await seedMerchant();
    await request("bk1");
    server.monei.change("pay-1", { status: "EXPIRED" });
    await visitRetry("bk1");
    await pay("pay-2");
    vi.setSystemTime(Date.UTC(2027, 1, 1, 9, 59));
    // Only the replaced payment is left to read.
    server.calcom.setStatus("bk1", "accepted");
    expect((await server.connections.readOpenRows(connectionId))?.hasOpenRows).toBe(true);
    if (status === "PENDING_PROCESSING") {
      server.monei.change("pay-1", { status });
      await sweepAfter(minute);
      expect(await getPayment("pay-1")).toMatchObject({ dueSK: "0001801476300000#PAY#pay-1" });
    }
    server.monei.change("pay-1", { status: "SUCCEEDED" });

    await sweepAfter(5 * minute);

    expect(await getPayment("pay-1")).toMatchObject({ refund: "refunded" });
    expect(server.monei.get("pay-2").status).toBe("SUCCEEDED");
  });

  it("reads an ended payment of a declined booking once more, and then leaves it", async () => {
    const { request, sendCallback, getPayment } = await seedMerchant();
    await request("bk1");
    await sweepAfter(2 * hour);
    await sendCallback("pay-1");
    expect(await getPayment("pay-1")).toMatchObject({ checkSK: "0001801483200000#PAY#pay-1" });

    await sweepAfter(hour);

    const row = await getPayment("pay-1");
    expect(row).not.toHaveProperty("checkPK");
    expect(row).not.toHaveProperty("duePK");
  });
});

describe("callbacks", () => {
  it("does not ask MONEI about an unknown connection or payment", async () => {
    const { sendCallback } = await seedMerchant();
    const unknown = "00000000-0000-4000-8000-000000000000";

    expect(await sendCallback("pay-9")).toBe("unknown_payment");
    expect(await server.ctx.bookingPayments.onMoneiResult(unknown, "pay-9", new Deadline(5_000))).toBe(
      "unknown_connection",
    );
    expect(server.monei.listCalls("read")).toEqual([]);
  });

  // A payment made elsewhere confirms the booking.
  it.each([
    ["another mode", { livemode: true }],
    ["another amount", { amount: 1 }],
    ["another currency", { currency: "USD" }],
    ["another order", { orderId: "bk2" }],
  ])("changes nothing for a paid payment of %s", async (_case, fields) => {
    const { request, pay, getBooking } = await seedMerchant();
    await request("bk1");
    server.monei.change("pay-1", fields);

    await pay("pay-1");

    expect(await getBooking("bk1")).toMatchObject({ state: "pending", dueSK: "0001801479600000#BK#bk1" });
    expect(server.calcom.listCalls("confirm")).toEqual([]);
    expect(server.monei.listCalls("refund")).toEqual([]);
  });

  it("changes nothing for a paid payment of another account", async () => {
    const { connectionId, request, pay, getBooking } = await seedMerchant();
    await request("bk1");
    await patchConnection(connectionId, { moneiAccountId: "acct-other" });

    await pay("pay-1");

    expect(await getBooking("bk1")).toMatchObject({ state: "pending" });
    expect(server.calcom.listCalls("confirm")).toEqual([]);
    // The money is in an account that our key does not open.
    expect(listLogs("critical")).toEqual(["payment_not_ours"]);
  });
});

describe("row 17b: Cal.com does not return a booking that waits for its money or our confirm", () => {
  // The booker paid, or can pay, for a slot that is still held, and the row is closed for good.
  it.each<[string, (merchant: Merchant) => Promise<void>]>([
    [
      "before it is paid",
      async ({ sendWebhook, pay }) => {
        server.calcom.failNext("read", 404);
        await sendWebhook("bk1");
        await pay("pay-1");
      },
    ],
    [
      "when it is paid",
      async ({ pay }) => {
        server.calcom.failNext("read", 404);
        await pay("pay-1");
      },
    ],
    [
      "right after our confirm",
      async ({ pay }) => {
        server.calcom.interruptWith((step) => {
          if (step === "confirm") server.calcom.failNext("read", 404);
        });
        await pay("pay-1");
      },
    ],
    [
      "when it is paid, after an outage of over an hour",
      async ({ pay }) => {
        server.calcom.failEvery("read", 503);
        await pay("pay-1");
        for (const wait of [5, 10, 20]) await sweepAfter(wait * minute);
        server.calcom.endOutages();
        server.calcom.failNext("read", 404);
        await sweepAfter(40 * minute);
      },
    ],
    [
      "when it is paid, and again after an outage and our confirm",
      async ({ pay }) => {
        server.calcom.failNext("read", 404);
        await pay("pay-1");
        server.calcom.failEvery("read", 503);
        for (const wait of [5, 10, 20]) await sweepAfter(wait * minute);
        server.calcom.endOutages();
        server.calcom.interruptWith((step) => {
          if (step === "confirm") server.calcom.failNext("read", 404);
        });
        await sweepAfter(40 * minute);
      },
    ],
  ])("confirms a booking that is missing once %s", async (_case, act) => {
    const merchant = await seedMerchant();
    await merchant.request("bk1");

    await act(merchant);
    await sweepAfter(hour);

    expect(await merchant.getBooking("bk1")).toMatchObject({ state: "confirmed" });
    expect(server.monei.get("pay-1").status).toBe("SUCCEEDED");
    expect(listLogs("critical")).not.toContain("confirmed_booking_cancelled");
  });

  it.each(["right before", "right after"])("ends no booking that is missing once %s our decline", async (moment) => {
    const { request, getBooking } = await seedMerchant();
    await request("bk1");
    const last = moment === "right before" ? () => server.monei.listCalls("cancel") : () => server.calcom.listCalls("decline");
    server.calcom.interruptWith((step) => {
      if (step !== "read" || last().length === 0) return;
      server.calcom.interruptWith(undefined);
      server.calcom.failNext("read", 404);
    });

    await sweepAfter(2 * hour);
    expect(await getBooking("bk1")).toMatchObject({ state: "pending" });
    await sweepAfter(5 * minute);

    expect(await getBooking("bk1")).toMatchObject({ state: "closed_unpaid" });
    expect(server.calcom.listCalls("decline")).toEqual(["bk1"]);
  });

  // Two 404s hours apart end a booking that a read found in between.
  it("starts the hour again after a read that finds the booking", async () => {
    const { request, sendWebhook, getBooking } = await seedMerchant();
    await request("bk1");
    server.calcom.failNext("read", 404);
    await sendWebhook("bk1");
    await sweepAfter(5 * minute);
    server.calcom.failNext("read", 404);

    await sweepAfter(70 * minute);
    await sendWebhook("bk1");

    expect(await getBooking("bk1")).toMatchObject({ state: "pending" });
    expect(server.monei.get("pay-1").status).toBe("PENDING");
  });

  // The hour without an answer would count as an early cancel: a late cancel is then paid back.
  it("does not take an hour of 404s for the cancel time of a booking that comes back", async () => {
    const { request, pay, sendWebhook, getBooking } = await seedMerchant();
    await request("bk1");
    server.monei.change("pay-1", { status: "PENDING_PROCESSING" });
    server.calcom.failEvery("read", 404);
    await sendWebhook("bk1");
    await sweepAfter(61 * minute);
    server.calcom.endOutages();
    await pay("pay-1");
    expect(await getBooking("bk1")).toMatchObject({ state: "confirmed" });
    vi.setSystemTime(Date.UTC(2027, 1, 28, 12));
    server.calcom.setStatus("bk1", "cancelled");

    await sendWebhook("bk1", { isCancel: true });

    expect(await getBooking("bk1")).toMatchObject({ state: "cancelled_kept" });
    expect(server.monei.listCalls("refund")).toEqual([]);
  });

  // The merchant loses the money of a booker who cancelled too late.
  it("does not take a 404 on a confirmed booking for the time of a later cancel", async () => {
    const { request, pay, sendWebhook, getBooking } = await seedMerchant();
    await request("bk1");
    await pay("pay-1");
    server.calcom.failEvery("read", 404);
    await sendWebhook("bk1");
    for (const wait of [5, 10, 20, 40]) await sweepAfter(wait * minute);
    expect(listLogs("critical")).toEqual(["paid_booking_gone"]);
    server.calcom.endOutages();
    vi.setSystemTime(Date.UTC(2027, 1, 28, 12));
    server.calcom.setStatus("bk1", "cancelled");

    await sendWebhook("bk1", { isCancel: true });

    expect(await getBooking("bk1")).toMatchObject({ state: "cancelled_kept" });
    expect(server.monei.listCalls("refund")).toEqual([]);
  });

  // Money for a booking that does not exist, and nobody knows.
  it("refunds a booking that is gone and was paid through the link in the meantime, with one alarm", async () => {
    const { request, sendWebhook, pay, getBooking } = await seedMerchant();
    await request("bk1");
    server.calcom.remove("bk1");
    await sendWebhook("bk1");
    vi.setSystemTime(Date.now() + 30 * minute);
    // An outage between two 404s says nothing about the booking.
    server.calcom.failNext("read", 503);

    await pay("pay-1");
    expect(await getBooking("bk1")).toMatchObject({ state: "paid" });
    expect(listLogs("critical")).toEqual([]);
    for (const wait of [30, 30]) await sweepAfter(wait * minute);

    expect(await getBooking("bk1")).toMatchObject({ state: "cancelled_refunded" });
    expect(server.monei.get("pay-1").status).toBe("REFUNDED");
    expect(listLogs("critical")).toEqual(["paid_booking_gone"]);
  });

  // A link that still takes money, or an alarm for each booking that a merchant deletes.
  it("closes a booking that is gone and was never paid, with no alarm", async () => {
    const { request, sendWebhook, getBooking } = await seedMerchant({ mode: "live" });
    server.monei.failNext("link", 503);
    await request("bk1");
    server.calcom.remove("bk1");
    await sendWebhook("bk1");

    for (const wait of [30, 31]) await sweepAfter(wait * minute);

    expect(await getBooking("bk1")).toMatchObject({ state: "closed_unpaid" });
    expect(server.monei.get("pay-1").status).toBe("CANCELED");
    expect(listLogs("critical")).toEqual([]);
  });
});

describe("refunds", () => {
  /** A paid booking that the host rejects. */
  async function rejectPaid(prepare: () => void) {
    const merchant = await seedMerchant();
    await merchant.request("bk1");
    await merchant.pay("pay-1");
    server.calcom.setStatus("bk1", "rejected");
    prepare();
    await merchant.sendWebhook("bk1", { isCancel: true });
    return merchant;
  }

  // The merchant was faster in the dashboard: a refund call would be a second one.
  it("does not refund again what the merchant refunded", async () => {
    const { getPayment } = await rejectPaid(() =>
      server.monei.change("pay-1", { status: "REFUNDED", refundedAmount: 5000 }),
    );

    expect(await getPayment("pay-1")).toMatchObject({ refund: "refunded" });
    expect(server.monei.listCalls("refund")).toEqual([]);
  });

  // The merchant would be told to give back money that is back already.
  it("does not report a refusal when the merchant refunded between our read and our refund", async () => {
    const { getPayment } = await rejectPaid(() =>
      server.monei.interruptWith((step, id) => {
        if (step === "refund") server.monei.change(id, { status: "REFUNDED", refundedAmount: 5000 });
      }),
    );

    expect(await getPayment("pay-1")).toMatchObject({ refund: "refunded" });
    expect(listLogs("critical")).toEqual([]);
  });

  it("refunds the rest of a payment that was refunded in part", async () => {
    await rejectPaid(() => server.monei.change("pay-1", { status: "PARTIALLY_REFUNDED", refundedAmount: 2000 }));

    expect(server.monei.getBodies("refund")).toEqual([{ amount: 3000, refundReason: "requested_by_customer" }]);
    expect(server.monei.get("pay-1")).toMatchObject({ status: "REFUNDED", refundedAmount: 5000 });
  });

  // A second refund of the same money.
  it("does not refund again when the answer to the first refund got lost", async () => {
    const { getPayment } = await rejectPaid(() => server.monei.failNext("refund", "no answer", { isDone: true }));
    expect(await getPayment("pay-1")).toMatchObject({ refund: "refunding" });

    await sweepAfter(5 * minute);

    expect(await getPayment("pay-1")).toMatchObject({ refund: "refunded" });
    expect(server.monei.listCalls("refund")).toEqual(["pay-1"]);
  });

  it.each([409, 429, 500])("tries a refund again after a %i", async (status) => {
    const { getPayment } = await rejectPaid(() => server.monei.failNext("refund", status));
    expect(await getPayment("pay-1")).toMatchObject({ refund: "refunding", dueSK: "0001801472700000#PAY#pay-1" });

    await sweepAfter(5 * minute);

    expect(await getPayment("pay-1")).toMatchObject({ refund: "refunded" });
    expect(listLogs("critical")).toEqual([]);
  });

  // The merchant took the key away: they must repair it. One who left has the alert of the refund only.
  it.each([
    ["", {}, ["monei_key_refused"]],
    [" on a disconnected connection", { disconnectedAt: 1_801_474_200_000 }, []],
  ])("tries a refund again after a 401%s", async (_case, connection, alerts) => {
    const { connectionId, getPayment, request, pay, sendWebhook } = await seedMerchant();
    await request("bk1");
    await pay("pay-1");
    await patchConnection(connectionId, { status: "active", ...connection });
    server.calcom.setStatus("bk1", "rejected");
    server.monei.failNext("refund", 401);
    server.monei.failNext("refund", 401);

    await sendWebhook("bk1", { isCancel: true });
    await sweepAfter(5 * minute);
    expect(await getPayment("pay-1")).toMatchObject({ refund: "refunding" });
    // Two failures on one day are one alarm.
    expect(listLogs("critical")).toEqual(alerts);

    await sweepAfter(10 * minute);
    expect(await getPayment("pay-1")).toMatchObject({ refund: "refunded" });
  });

  // Two refusals and an outage between them are no three refusals in a row: nobody would try it again.
  it("counts the refusals of a refund again after another failure", async () => {
    const { getPayment } = await rejectPaid(() => {
      for (const status of [400, 400, 503, 400, 400]) server.monei.failNext("refund", status);
    });

    for (const wait of [5, 10, 20, 40]) await sweepAfter(wait * minute);
    expect(await getPayment("pay-1")).toMatchObject({ refund: "refunding" });
    await sweepAfter(hour);

    expect(await getPayment("pay-1")).toMatchObject({ refund: "refunded" });
  });

  it("goes on with a refund whose payment MONEI does not return three times", async () => {
    const { getPayment } = await rejectPaid(() => {
      for (let count = 0; count < 3; count += 1) server.monei.failNext("read", 404);
    });

    for (const wait of [5, 10, 20]) await sweepAfter(wait * minute);

    expect(await getPayment("pay-1")).toMatchObject({ refund: "refunded" });
    expect(listLogs("critical")).toEqual([]);
  });

  // Only the merchant can give the money back by hand, and the page shows them a failed refund only.
  it("gives a refund up, with one alarm, when MONEI does not return its payment for an hour", async () => {
    const { getPayment } = await rejectPaid(() => server.monei.failEvery("read", 404));

    for (const wait of [5, 10, 20]) await sweepAfter(wait * minute);
    expect(await getPayment("pay-1")).toMatchObject({ refund: "refunding" });
    for (const wait of [40, 60]) await sweepAfter(wait * minute);

    expect(await getPayment("pay-1")).toMatchObject({ refund: "refund_failed" });
    expect(listLogs("critical")).toEqual(["refund_failed"]);
  });

  // MONEI also refuses while another refund of the payment runs.
  it("reports a refund that MONEI refuses three times, and does not try it again", async () => {
    const { getPayment } = await rejectPaid(() => {
      for (let count = 0; count < 3; count += 1) server.monei.failNext("refund", 400);
    });
    await sweepAfter(5 * minute);
    expect(await getPayment("pay-1")).toMatchObject({ refund: "refunding" });
    expect(listLogs("critical")).toEqual([]);

    await sweepAfter(10 * minute);

    const row = await getPayment("pay-1");
    expect(row).toMatchObject({ refund: "refund_failed" });
    expect(row).not.toHaveProperty("duePK");
    expect(listLogs("critical")).toEqual(["refund_failed"]);
  });
});

describe("pay visits", () => {
  const bookingPage = { page: "booking", url: "https://app.cal.com/booking/bk1" };

  // A booker with time left who cannot pay.
  it("offers a new attempt after an expired one, and always leads to the current payment", async () => {
    const { request, visitReturn, visitRetry, getBooking } = await seedMerchant();
    await request("bk1");
    vi.setSystemTime(Date.UTC(2027, 1, 1, 9, 20));
    server.monei.change("pay-1", { status: "EXPIRED" });
    expect(await visitReturn("bk1")).toEqual({ page: "retry" });

    expect(await visitRetry("bk1")).toEqual({ page: "pay", url: "https://secure.monei.com/payments/pay-2" });

    // The first mail opens the same address.
    expect(await visitReturn("bk1")).toEqual({ page: "pay", url: "https://secure.monei.com/payments/pay-2" });
    expect(await getBooking("bk1")).toMatchObject({ paymentId: "pay-2" });
    expect(server.monei.getBodies("create")).toMatchObject([{ orderId: "bk1" }, { orderId: "bk1" }]);
    expect(server.monei.listCalls("link")).toEqual(["pay-1"]);
  });

  // Anyone with the address of the page could make payments without end, and their reads would hold up the
  // refunds and declines of the merchant's other bookings.
  it("shows the payment that can still be paid again instead of making a new one", async () => {
    const { request, visitRetry } = await seedMerchant();
    await request("bk1");

    expect(await visitRetry("bk1")).toEqual({ page: "pay", url: "https://secure.monei.com/payments/pay-1" });

    expect(server.monei.listCalls("cancel")).toEqual([]);
    expect(server.monei.listCalls("create")).toEqual(["pay-1"]);
  });

  it("makes at most 10 payments for a chain, also when the booking moves", async () => {
    const { request, sendWebhook, visitRetry, visitReturn } = await seedMerchant();
    await request("bk1");
    for (let count = 1; count <= 6; count += 1) {
      server.monei.change(`pay-${count}`, { status: "FAILED" });
      await visitRetry("bk1");
    }
    server.calcom.reschedule("bk1", "bk2");
    await sendWebhook("bk2");
    for (let count = 7; count <= 9; count += 1) {
      server.monei.change(`pay-${count}`, { status: "FAILED" });
      expect(await visitReturn("bk2")).toEqual({ page: "retry" });
      await visitRetry("bk2");
    }
    server.monei.change("pay-10", { status: "FAILED" });

    expect(await visitReturn("bk2")).toEqual({ page: "closed" });
    expect(await visitRetry("bk2")).toEqual({ page: "closed" });

    expect(server.monei.listCalls("create")).toHaveLength(10);
  });

  // A booker with time left who cannot pay any more.
  it.each([400, 503])("offers another try when MONEI answers the new payment with a %i", async (status) => {
    const { request, visitReturn, visitRetry } = await seedMerchant();
    await request("bk1");
    server.monei.change("pay-1", { status: "EXPIRED" });
    server.monei.failNext("create", status);

    expect(await visitRetry("bk1")).toEqual({ page: "unavailable" });

    expect(await visitReturn("bk1")).toEqual({ page: "retry" });
    expect(await visitRetry("bk1")).toMatchObject({ page: "pay" });
  });

  // The booker is asked to pay for a second time while the first payment runs.
  it("makes no second payment when MONEI does not return the current one once", async () => {
    const { request, visitReturn, visitRetry } = await seedMerchant();
    await request("bk1");
    server.monei.failNext("read", 404);
    expect(await visitReturn("bk1")).toEqual({ page: "unavailable" });
    server.monei.failNext("read", 404);
    expect(await visitRetry("bk1")).toEqual({ page: "unavailable" });

    expect(await visitRetry("bk1")).toEqual({ page: "pay", url: "https://secure.monei.com/payments/pay-1" });
    expect(server.monei.listCalls("create")).toEqual(["pay-1"]);
  });

  it("confirms on the return of a booker whose callback is not here yet", async () => {
    const { request, visitReturn, getBooking } = await seedMerchant();
    await request("bk1");
    server.monei.change("pay-1", { status: "SUCCEEDED" });

    expect(await visitReturn("bk1")).toEqual(bookingPage);

    expect(await getBooking("bk1")).toMatchObject({ state: "confirmed" });
  });

  // A second payment while the bank still works on the first.
  it.each([
    ["is being processed", { status: "PENDING_PROCESSING" }],
    ["waits for 3DS", { nextAction: { type: "CHALLENGE", redirectUrl: "https://secure.monei.com/3ds" } }],
    ["waits for the bank's app", { nextAction: { type: "BIZUM_CHALLENGE", redirectUrl: "https://secure.monei.com/b" } }],
  ])("shows the processing page while the payment %s", async (_case, fields) => {
    const { request, visitReturn, visitRetry } = await seedMerchant();
    await request("bk1");
    server.monei.change("pay-1", fields);

    expect(await visitReturn("bk1")).toEqual({ page: "processing" });
    expect(await visitRetry("bk1")).toEqual({ page: "processing" });

    expect(server.monei.listCalls("cancel")).toEqual([]);
    expect(server.monei.listCalls("create")).toHaveLength(1);
  });

  // A reload that charges again, or a payment for a booking that ended.
  it.each<[string, Record<string, unknown>, object]>([
    ["paid", { state: "paid" }, bookingPage],
    ["confirmed", { state: "confirmed" }, bookingPage],
    ["confirmed_unpaid", { state: "confirmed_unpaid" }, bookingPage],
    ["closed_unpaid", { state: "closed_unpaid" }, { page: "closed" }],
    ["cancelled_kept", { state: "cancelled_kept" }, { page: "closed" }],
    ["cancelled_refunded", { state: "cancelled_refunded" }, { page: "closed" }],
    ["pending, but past its deadline", { deadlineAt: 1_801_472_400_000 }, { page: "closed" }],
  ])("makes no new payment for a booking that is %s", async (_case, fields, page) => {
    const { connectionId, request, visitRetry, visitReturn } = await seedMerchant();
    await request("bk1");
    await patchRow(connectionId, "BK#bk1", fields);

    expect(await visitRetry("bk1")).toEqual(page);
    expect(await visitReturn("bk1")).toEqual(page);

    expect(server.monei.listCalls("create")).toHaveLength(1);
  });

  it.each([{ status: "needs_reconnect" }, { disconnectedAt: 1_801_474_200_000 }])(
    "makes no new payment on a connection with %j",
    async (fields) => {
      const { connectionId, request, visitRetry } = await seedMerchant();
      await request("bk1");
      await patchConnection(connectionId, fields);

      expect(await visitRetry("bk1")).toEqual({ page: "paused" });

      expect(server.monei.listCalls("create")).toHaveLength(1);
      expect(server.monei.get("pay-1").status).toBe("PENDING");
    },
  );

  it("closes a booking that was cancelled in the meantime instead of making a payment", async () => {
    const { request, visitRetry, getBooking } = await seedMerchant();
    await request("bk1");
    server.monei.change("pay-1", { status: "EXPIRED" });
    server.calcom.setStatus("bk1", "cancelled");

    expect(await visitRetry("bk1")).toEqual({ page: "closed" });

    expect(await getBooking("bk1")).toMatchObject({ state: "closed_unpaid" });
    expect(server.monei.listCalls("create")).toHaveLength(1);
  });

  // A payment that nobody can pay any more, or an error page for a booking that is over.
  it.each<[string, () => void]>([
    ["starts earlier now", () => server.calcom.setStatus("bk1", "pending", { start: "2027-02-01T09:10:00.000Z" })],
    [
      "passes its deadline while we read it",
      () => server.calcom.interruptWith((step) => void (step === "read" && vi.setSystemTime(Date.UTC(2027, 1, 1, 11)))),
    ],
  ])("makes no new payment for a booking that %s", async (_case, change) => {
    const { request, visitRetry } = await seedMerchant();
    await request("bk1");
    vi.setSystemTime(Date.UTC(2027, 1, 1, 9, 20));
    server.monei.change("pay-1", { status: "EXPIRED" });
    change();

    expect(await visitRetry("bk1")).toEqual({ page: "closed" });

    expect(server.monei.listCalls("create")).toEqual(["pay-1"]);
  });

  it("shows the processing page after three tries on a held lock", async () => {
    const { request, holdChain, visitRetry } = await seedMerchant();
    await request("bk1");

    expect(await holdChain("bk1", () => visitRetry("bk1"))).toEqual({ page: "processing" });

    expect(server.monei.listCalls("create")).toHaveLength(1);
  });

  it("goes on when the lock is free again within a second", async () => {
    const { request, holdChain, visitRetry } = await seedMerchant();
    await request("bk1");

    let visit: ReturnType<typeof visitRetry> | undefined;
    await holdChain("bk1", async () => {
      visit = visitRetry("bk1");
      await sleep(300);
    });

    expect(await visit).toEqual({ page: "pay", url: "https://secure.monei.com/payments/pay-1" });
  });
});
