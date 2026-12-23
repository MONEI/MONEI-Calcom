import { createHmac } from "node:crypto";
import nock from "nock";
import { describe, expect, it, vi } from "vitest";
import { calcomApi } from "./apiServer.ts";
import { hour, minute, useBookings } from "./bookingServer.ts";

const server = useBookings();
const { ctx, call, patchConnection, listLogs, sweepAfter } = server;

/** A merchant whose webhook secret is not the one of the other merchants. */
async function seedMerchant(options?: Parameters<typeof server.seedMerchant>[0]) {
  const merchant = await server.seedMerchant(options);
  const { connectionId } = merchant;
  const secret = `secret-of-${connectionId}`;
  await patchConnection(connectionId, { webhookSecret: await ctx.secrets.encrypt(secret) });

  /** Delivers a webhook as Cal.com does, from no origin. */
  function deliver(triggerEvent: string, uid: string, { signedWith = secret } = {}) {
    const rawBody = JSON.stringify({ triggerEvent, createdAt: "2027-02-01T09:00:00.000Z", payload: { uid } });
    const signature = createHmac("sha256", signedWith).update(rawBody).digest("hex");
    return call("POST", `/api/webhooks/calcom/${connectionId}`, {
      origin: undefined,
      headers: { "x-cal-signature-256": signature },
      rawBody,
    });
  }
  return { ...merchant, secret, deliver };
}

/** The path and query that MONEI got for `name` in its first create call. */
function readSentPath(name: "callbackUrl" | "completeUrl") {
  const [body] = server.monei.getBodies("create") as [Record<string, string>];
  const { pathname, search } = new URL(body[name] ?? "");
  return `${pathname}${search}`;
}

/** No connection has them. DynamoDB refuses a key as long as the last one: a stranger could raise the alarm. */
const unknownConnections = [
  ["id", "0b7c1f0e-5a55-4a0e-9f0e-2f4f8a1f6c11"],
  ["key of 3000 characters", "a".repeat(3_000)],
] as const;

function sendCallback(path: string, body: unknown) {
  return call("POST", path, { origin: undefined, body });
}

describe("the Cal.com webhook", () => {
  it("makes the booking of BOOKING_REQUESTED and sends its link", async () => {
    const { add, deliver, getBooking } = await seedMerchant();
    add("bk1");

    expect((await deliver("BOOKING_REQUESTED", "bk1")).status).toBe(200);

    expect(await getBooking("bk1")).toMatchObject({ state: "pending", paymentId: "pay-1" });
    expect(server.monei.listCalls("link")).toEqual(["pay-1"]);
  });

  // A moved booking with no row gets no refund. The host's reschedule sends only this event.
  it("finds the chain of a new uid in BOOKING_RESCHEDULED", async () => {
    const { request, pay, deliver, getBooking, getPayment } = await seedMerchant();
    await request("bk1");
    await pay("pay-1");
    server.calcom.reschedule("bk1", "bk2", { by: "host" });

    expect((await deliver("BOOKING_RESCHEDULED", "bk2")).status).toBe(200);

    expect(await getBooking("bk2")).toMatchObject({ state: "confirmed", chainId: "bk1", paymentId: "pay-1" });
    expect(await getPayment("pay-1")).toMatchObject({ uid: "bk2" });
  });

  // An in-time cancel refused, or a late one refunded, because the wrong events count as a cancel.
  it.each([
    ["BOOKING_CANCELLED", Date.UTC(2027, 1, 1, 9)],
    ["BOOKING_REJECTED", Date.UTC(2027, 1, 1, 9)],
    ["BOOKING_RESCHEDULED", undefined],
    ["BOOKING_REQUESTED", undefined],
  ])("stores the arrival of %s as cancel time %s", async (triggerEvent, webhookAt) => {
    const { request, deliver, holdChain, getBooking } = await seedMerchant();
    await request("bk1");

    const response = await holdChain("bk1", () => deliver(triggerEvent, "bk1"));

    expect(response.status).toBe(200);
    expect((await getBooking("bk1"))?.webhookAt).toBe(webhookAt);
  });

  // Anyone could cancel or refund the bookings of a merchant.
  it.each<[string, (merchant: Awaited<ReturnType<typeof seedMerchant>>) => Promise<Response>]>([
    [
      "the secret of another connection",
      async ({ deliver }) => deliver("BOOKING_REQUESTED", "bk1", { signedWith: (await seedMerchant()).secret }),
    ],
    [
      "no signature",
      async ({ connectionId }) =>
        call("POST", `/api/webhooks/calcom/${connectionId}`, {
          body: { triggerEvent: "BOOKING_REQUESTED", payload: { uid: "bk1" } },
        }),
    ],
  ])("refuses a webhook with %s", async (_case, send) => {
    const merchant = await seedMerchant();
    merchant.add("bk1");

    expect((await send(merchant)).status).toBe(401);

    expect(server.calcom.listCalls("read")).toEqual([]);
    expect(await merchant.getBooking("bk1")).toBeUndefined();
  });

  // One merchant cancels or bills the booking of another.
  it.each([
    ["shows", undefined, 200],
    ["refuses", 403, 502],
  ])("changes nothing for the uid of another merchant that Cal.com %s", async (_case, answer, status) => {
    const other = await seedMerchant();
    await other.request("bkOther");
    const before = await other.getBooking("bkOther");
    const { deliver, getBooking } = await seedMerchant();
    if (answer !== undefined) server.calcom.failNext("read", answer);

    expect((await deliver("BOOKING_CANCELLED", "bkOther")).status).toBe(status);

    expect(await other.getBooking("bkOther")).toEqual(before);
    expect(await getBooking("bkOther")).toBeUndefined();
    expect(server.monei.listCalls("create")).toEqual(["pay-1"]);
    expect(listLogs("critical")).toEqual([]);
  });

  // A booking with no row and no second delivery waits 15 minutes for the scan. An outage of Cal.com
  // must not raise the alarm for each delivery.
  it("asks for another delivery, without an alarm, when Cal.com does not show a new booking", async () => {
    const { add, deliver, getBooking } = await seedMerchant();
    add("bk1");
    server.calcom.failNext("read", 500);

    expect((await deliver("BOOKING_REQUESTED", "bk1")).status).toBe(503);
    expect(listLogs("warning")).toEqual(["calcom_webhook_failed"]);
    expect(listLogs("critical")).toEqual([]);

    expect((await deliver("BOOKING_REQUESTED", "bk1")).status).toBe(200);
    expect(await getBooking("bk1")).toMatchObject({ state: "pending" });
  });

  // The host moved a booking that we do not read any more, and only this webhook tells. The new booking is
  // accepted, so no scan finds it, and a cancel of it is never paid back.
  it("asks for another delivery when Cal.com does not return a new booking once", async () => {
    const { request, pay, deliver, getBooking } = await seedMerchant();
    await request("bk1", { start: "2027-02-01T12:00:00.000Z" });
    await pay("pay-1");
    await sweepAfter(3 * hour);
    expect(await getBooking("bk1")).not.toHaveProperty("checkPK");
    server.calcom.reschedule("bk1", "bk2", { by: "host", start: "2027-03-01T10:00:00.000Z" });
    server.calcom.failNext("read", 404);

    expect((await deliver("BOOKING_RESCHEDULED", "bk2")).status).toBe(502);
    expect((await deliver("BOOKING_RESCHEDULED", "bk2")).status).toBe(200);

    expect(await getBooking("bk2")).toMatchObject({ state: "confirmed", chainId: "bk1", paymentId: "pay-1" });
    expect(listLogs("critical")).toEqual([]);
  });

  // A booker who cancels after the merchant left still gets the money back.
  it("still refunds for a disconnected connection", async () => {
    const { connectionId, request, pay, deliver } = await seedMerchant();
    await request("bk1");
    await pay("pay-1");
    await patchConnection(connectionId, { disconnectedAt: Date.now() });
    server.calcom.setStatus("bk1", "cancelled");

    expect((await deliver("BOOKING_CANCELLED", "bk1")).status).toBe(200);

    expect(server.monei.get("pay-1").status).toBe("REFUNDED");
  });

  // Cal.com gives up after 20 s. A token refresh that starts late can lose the only answer with the new pair.
  it.each([
    ["refreshes an expired token after a slow first read", 5_000, true],
    ["leaves a known booking to the sweep when its token expired and the 15 s are running out", 6_100, false],
  ])("%s", async (_case, readMs, isRefreshed) => {
    const { request, deliver, getBooking } = await seedMerchant();
    await request("bk1");
    // A refresh needs 9 s, or its answer is lost.
    const now = performance.now.bind(performance);
    let extraMs = 0;
    vi.spyOn(performance, "now").mockImplementation(() => now() + extraMs);
    server.calcom.interruptWith((step) => {
      if (step === "read") extraMs = readMs;
    });
    server.calcom.failNext("read", 401);
    const refresh = nock(calcomApi).post("/v2/auth/oauth2/token").reply(500);

    expect((await deliver("BOOKING_CANCELLED", "bk1")).status).toBe(200);

    expect(refresh.isDone()).toBe(isRefreshed);
    expect(await getBooking("bk1")).toMatchObject({ state: "pending", dueSK: "0001801472700000#BK#bk1" });
  });

  // Cal.com's test event, and a uid that would lead to another Cal.com address or row.
  it.each([
    ["PING", "bk1"],
    ["BOOKING_CANCELLED", "../event-types"],
    ["BOOKING_CANCELLED", ""],
  ])("accepts and ignores a signed %s for the uid '%s'", async (triggerEvent, uid) => {
    const { deliver } = await seedMerchant();

    expect((await deliver(triggerEvent, uid)).status).toBe(200);

    expect(server.calcom.listCalls("read")).toEqual([]);
    expect(listLogs("critical")).toEqual([]);
  });

  it.each(unknownConnections)("answers 404, without an alarm, for an unknown connection %s", async (_case, id) => {
    expect((await call("POST", `/api/webhooks/calcom/${id}`, { body: {} })).status).toBe(404);
    expect(listLogs("critical")).toEqual([]);
  });
});

describe("the MONEI callback", () => {
  it("confirms the booking through the address that the payment was made with", async () => {
    const { request, getBooking } = await seedMerchant();
    await request("bk1");
    server.monei.change("pay-1", { status: "SUCCEEDED" });

    expect((await sendCallback(readSentPath("callbackUrl"), { id: "pay-1" })).status).toBe(200);

    expect(await getBooking("bk1")).toMatchObject({ state: "confirmed" });
  });

  // MONEI repeats a refused callback for hours, and mails the merchant about it.
  it("answers 200 while another worker has the chain, and the sweep confirms", async () => {
    const { request, holdChain, getBooking } = await seedMerchant();
    await request("bk1");
    server.monei.change("pay-1", { status: "SUCCEEDED" });

    const response = await holdChain("bk1", () => sendCallback(readSentPath("callbackUrl"), { id: "pay-1" }));
    expect(response.status).toBe(200);
    expect(await getBooking("bk1")).toMatchObject({ state: "pending" });
    await sweepAfter(5 * minute);

    expect(await getBooking("bk1")).toMatchObject({ state: "confirmed" });
  });

  // A stranger who knows the address makes us call MONEI.
  it.each([{ id: "pay-9" }, { id: "../payments" }, { status: "SUCCEEDED" }])("answers 401 for %j", async (body) => {
    const { request } = await seedMerchant();
    await request("bk1");

    expect((await sendCallback(readSentPath("callbackUrl"), body)).status).toBe(401);

    expect(server.monei.listCalls("read")).toEqual([]);
  });

  // MONEI would send a callback again and again for a connection that was purged.
  it.each(unknownConnections)("answers 204, without an alarm, for an unknown connection %s", async (_case, id) => {
    expect((await sendCallback(`/api/callbacks/monei/${id}`, { id: "pay-1" })).status).toBe(204);
    expect(listLogs("critical")).toEqual([]);
  });

  // A paid booking is lost when MONEI takes the callback for delivered.
  it("answers 500 with an alarm when the callback could not be stored", async () => {
    const { connectionId, request } = await seedMerchant();
    await request("bk1");
    await patchConnection(connectionId, { purgingAt: Date.now() });

    expect((await sendCallback(readSentPath("callbackUrl"), { id: "pay-1" })).status).toBe(500);

    expect(listLogs("critical")).toEqual(["request_failed"]);
  });
});

describe("the return page", () => {
  function visit(path: string, language = "en") {
    return call("GET", path, { origin: undefined, headers: { "accept-language": language } });
  }

  // A page whose form the browser sends with `Origin: null`, so that nobody can try again.
  it("offers a new attempt whose form leads to the new payment", async () => {
    const { request } = await seedMerchant();
    await request("bk1");
    server.monei.change("pay-1", { status: "EXPIRED" });
    const returnPath = readSentPath("completeUrl");

    const response = await visit(returnPath, "fr-FR");
    const html = await response.text();
    expect(response.status).toBe(200);
    expect(html).toContain('<html lang="fr">');
    expect(html).toContain('data-state="retry"');
    expect(response.headers.get("referrer-policy")).toBe("same-origin");
    expect(response.headers.get("content-security-policy")).toContain("form-action 'self' https:;");

    const [, action = ""] = /<form method="post" action="([^"]+)">/.exec(html) ?? [];
    const { pathname, search } = new URL(action, `https://app.example.test${returnPath}`);
    const retried = await call("POST", `${pathname}${search}`);
    // Not a page: its reload would make one more payment.
    expect(retried.status).toBe(303);
    expect(retried.headers.get("location")).toBe("https://secure.monei.com/payments/pay-2");
  });

  it("leads to the payment page of a payment that is still open", async () => {
    const { request } = await seedMerchant();
    await request("bk1");

    const response = await visit(readSentPath("completeUrl"));

    expect(response.status).toBe(200);
    expect(await response.text()).toContain('href="https://secure.monei.com/payments/pay-1"');
    expect(response.headers.get("referrer-policy")).toBe("no-referrer");
  });

  // The link in the first mail has the uid that the booking had then.
  it("leads from the old uid of a moved chain to the live booking", async () => {
    const { request, pay, sendWebhook } = await seedMerchant();
    await request("bk1");
    await pay("pay-1");
    server.calcom.reschedule("bk1", "bk2");
    await sendWebhook("bk2");

    const response = await visit(readSentPath("completeUrl"));

    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe("https://app.cal.com/booking/bk2");
  });

  // A booker who may have paid reads that they did not, or reads our internals.
  it.each<[string, (merchant: Awaited<ReturnType<typeof seedMerchant>>) => Promise<void> | void, string[]]>([
    ["MONEI does not answer", () => server.monei.failNext("read", 500), []],
    [
      "the stored key cannot be read",
      ({ connectionId }) => patchConnection(connectionId, { moneiKey: "broken" }),
      ["pay_page_failed"],
    ],
  ])("says that the payment cannot be checked when %s", async (_case, breakVisit, alarms) => {
    const merchant = await seedMerchant();
    await merchant.request("bk1");
    await breakVisit(merchant);

    const response = await visit(`${readSentPath("completeUrl")}&email=ana@example.com`);
    const html = await response.text();

    expect(response.status).toBe(503);
    expect(html).toContain("We cannot check the payment");
    expect(html).toContain('href="return?uid=bk1"');
    expect(html).not.toMatch(/refused|Invalid|Error/);
    expect(listLogs("critical")).toEqual(alarms);
    expect(JSON.stringify(vi.mocked(console.error).mock.calls)).not.toContain("ana@example.com");
  });

  // A script in our page, the booking of another merchant, or an alarm that a stranger can raise.
  it.each([
    ["a script as uid", (id: string) => `/api/pay/${id}/return?uid=${encodeURIComponent('"><script>x</script>')}`],
    ["no uid", (id: string) => `/api/pay/${id}/return`],
    ["the uid of another merchant", (id: string) => `/api/pay/${id}/return?uid=bkOther`],
    ["a uid of 3000 characters", (id: string) => `/api/pay/${id}/return?uid=${"a".repeat(3_000)}`],
    ["a connection of 3000 characters", () => `/api/pay/${"a".repeat(3_000)}/return?uid=bk1`],
  ])("answers 404 for %s", async (_case, buildPath) => {
    const { connectionId } = await seedMerchant();
    await (await seedMerchant()).request("bkOther");

    const response = await visit(buildPath(connectionId));

    expect(response.status).toBe(404);
    expect(await response.text()).not.toContain("script");
    expect(listLogs("critical")).toEqual([]);
  });

  // Another site makes the booker's browser replace the payment that they are about to pay.
  it.each(["https://evil.test", "null", undefined])("refuses a new attempt from the origin %s", async (origin) => {
    const { connectionId, request } = await seedMerchant();
    await request("bk1");

    expect((await call("POST", `/api/pay/${connectionId}/retry?uid=bk1`, { origin })).status).toBe(403);

    expect(server.monei.listCalls("cancel")).toEqual([]);
    expect(server.monei.listCalls("create")).toEqual(["pay-1"]);
  });
});
