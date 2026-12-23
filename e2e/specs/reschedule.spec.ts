import type { Page } from "@playwright/test";
import { booker, host, readBooking } from "../scripts/calcom.ts";
import { readPaymentStatus } from "../scripts/monei.ts";
import { findConnectorBooking, waitForState } from "./support/settings.ts";
import { expect, test } from "./support/test.ts";

// A move that meets a sweep is left to the next one, 5 minutes later.
const moveTimeoutMs = 6 * 60_000;
test.describe.configure({ timeout: 10 * 60_000 });

/** The chain went on to `newUid` with its payment: the old booking has no row of its own any more. */
async function expectMoved({ oldUid, newUid, paymentId }: { oldUid: string; newUid: string; paymentId: string }) {
  await waitForState(newUid, "confirmed", { timeout: moveTimeoutMs });
  await expect.poll(async () => (await readBooking(newUid)).status, { timeout: 30_000 }).toBe("accepted");
  expect(await findConnectorBooking(oldUid)).toBeUndefined();
  // A payment of its own would show here: the page has the link of each booking that waits for its money.
  expect((await findConnectorBooking(newUid))?.payUrl).toBeUndefined();
  expect(await readPaymentStatus(paymentId)).toBe("SUCCEEDED");
}

/** The link in the mail that Cal.com sends after "Request reschedule". */
async function pickNewTime(page: Page, uid: string, start: string) {
  await page.goto(`https://cal.com/reschedule/${uid}?allowRescheduleForCancelledBooking=true`);
  await page.waitForURL(/rescheduleUid=/);
  const url = new URL(page.url());
  url.searchParams.set("date", start.slice(0, 10));
  url.searchParams.set("month", start.slice(0, 7));
  url.searchParams.set("slot", start);
  await page.goto(url.href);
  await page.getByRole("button", { name: /^(reschedule|confirm)/i }).click();
  await page.waitForURL(/\/booking\//, { timeout: 45_000 });
}

test("a booker who reschedules keeps the payment", async ({ page, run }) => {
  const eventType = await run.createPaidType({ name: "booker move", time: "11:30" });
  const { uid, paymentId } = await run.bookAndPay(eventType, page);

  const { uid: newUid } = await booker.reschedule(uid, eventType.slots.second);
  run.track(newUid);
  await expectMoved({ oldUid: uid, newUid, paymentId });
});

test("a host who reschedules keeps the payment, and a later cancel in time pays it back", async ({ page, run }) => {
  const eventType = await run.createPaidType({ name: "host move", time: "12:00" });
  const { uid, paymentId } = await run.bookAndPay(eventType, page);

  const { uid: newUid } = await host.reschedule(uid, eventType.slots.second);
  run.track(newUid);
  await expectMoved({ oldUid: uid, newUid, paymentId });

  await booker.cancel(newUid);
  await waitForState(newUid, "cancelled_refunded");
  await expect.poll(() => readPaymentStatus(paymentId), { timeout: 60_000 }).toBe("REFUNDED");
});

test("a new time after a late request of the host uses the kept payment", async ({ page, run }) => {
  const eventType = await run.createPaidType({ name: "host request", time: "12:30", refund: 720 });
  const { uid, paymentId } = await run.bookAndPay(eventType, page);

  await host.requestReschedule(uid);
  await waitForState(uid, "cancelled_kept");
  await pickNewTime(page, uid, eventType.slots.second);

  const { rescheduledToUid: newUid } = await readBooking(uid);
  if (!newUid) throw new Error("Cal.com does not name the new booking");
  run.track(newUid);
  await expectMoved({ oldUid: uid, newUid, paymentId });
});
