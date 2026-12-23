import {
  book,
  booker,
  changeEventType,
  countWebhooks,
  createEventType,
  deleteEventType,
  findSlots,
  readBooking,
  readEventType,
} from "../scripts/calcom.ts";
import { readPaymentStatus } from "../scripts/monei.ts";
import { payOnHostedPage, readPaymentId } from "./support/hosted.ts";
import { disconnect, findConnectorBooking, saveSettings, waitForState } from "./support/settings.ts";
import { expect, test } from "./support/test.ts";

test.skip(process.env.E2E_DISCONNECT !== "1", "It ends the connection: a person must sign in and connect again.");

test("a disconnect puts the event type back, and a paid booking keeps its refund rule", async ({ page }) => {
  test.setTimeout(90 * 60_000);
  const { id, title } = await createEventType(`E2E disconnect ${Date.now().toString(36)}`);
  let uid: string | undefined;
  try {
    await changeEventType(id, {
      description: "Original text.",
      confirmationPolicy: {
        type: "time",
        noticeThreshold: { unit: "hours", count: 1 },
        blockUnconfirmedBookingsInBooker: false,
      },
    });
    const { description, confirmationPolicy } = await readEventType(id);
    await saveSettings({ title, price: "10.00", refund: 0 });
    expect((await readEventType(id)).confirmationPolicy).not.toEqual(confirmationPolicy);

    // The connector looks once an hour at a booking of the next 48 hours, and once a day at a later one.
    ({ uid } = await book(id, (await findSlots(id, "14:00", { daysAhead: 1 })).first));
    console.log(`${new Date().toISOString()} booked ${uid}`);
    await expect.poll(async () => (await findConnectorBooking(uid!))?.linkSentAt, { timeout: 60_000 }).toBeDefined();
    const payUrl = (await findConnectorBooking(uid))?.payUrl;
    if (!payUrl) throw new Error("The connector shows no payment page for the booking");
    await page.goto(payUrl);
    await payOnHostedPage(page, { approve: true });
    await waitForState(uid, "confirmed", { timeout: 90_000 });

    expect(await disconnect()).toContain("You are disconnected. Your event types are back as they were.");
    expect(await readEventType(id)).toMatchObject({ description, confirmationPolicy });
    expect(await countWebhooks(id)).toBe(0);
    expect((await readBooking(uid)).status).toBe("accepted");

    // The webhook is gone too, so only the hourly look at the booking finds the cancel.
    await booker.cancel(uid);
    await expect
      .poll(() => readPaymentStatus(readPaymentId(payUrl)), { timeout: 75 * 60_000, intervals: [60_000] })
      .toBe("REFUNDED");
  } finally {
    if (uid && (await readBooking(uid)).status === "accepted") await booker.cancel(uid);
    await deleteEventType(id);
  }
});
