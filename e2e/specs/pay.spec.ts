import { booker, readBooking } from "../scripts/calcom.ts";
import { readVariable } from "../scripts/env.ts";
import { readPaymentStatus } from "../scripts/monei.ts";
import { payOnHostedPage, readPaymentId } from "./support/hosted.ts";
import { findConnectorBooking, readBookingText, waitForState } from "./support/settings.ts";
import { expect, test } from "./support/test.ts";

test("a paid booking is confirmed, and a cancel in time pays it back", async ({ page, run }) => {
  const eventType = await run.createPaidType({ name: "pay", time: "09:00" });
  const { uid, paymentId } = await run.bookAndPay(eventType, page);
  expect(await readPaymentStatus(paymentId)).toBe("SUCCEEDED");
  expect(await readBookingText(eventType.title)).toContain("Paid and confirmed.");

  await booker.cancel(uid);
  await waitForState(uid, "cancelled_refunded");
  await expect.poll(() => readPaymentStatus(paymentId), { timeout: 60_000 }).toBe("REFUNDED");
  // MONEI can show the refund before the connector stored it.
  await expect.poll(async () => (await findConnectorBooking(uid))?.isRefunding, { timeout: 60_000 }).toBe(false);
  expect(await readBookingText(eventType.title)).toContain("Cancelled and refunded.");
});

test("a booker whose payment failed tries again and pays once", async ({ page, run }) => {
  const eventType = await run.createPaidType({ name: "retry", time: "09:30" });
  const { uid, payUrl, paymentId: failedId } = await run.bookWithLink(eventType);
  await page.goto(payUrl);
  await payOnHostedPage(page, { approve: false });
  await page.waitForURL((url) => url.origin === readVariable("E2E_APP_URL"), { timeout: 60_000 });
  await expect(page.getByRole("heading", { name: "Your booking is waiting for payment" })).toBeVisible();

  await page.getByRole("button", { name: "Try again" }).click();
  await page.waitForURL("**/payments/*", { timeout: 60_000 });
  const paymentId = readPaymentId(page.url());
  expect(paymentId).not.toBe(failedId);
  await payOnHostedPage(page, { approve: true });

  await waitForState(uid, "confirmed", { timeout: 90_000 });
  expect((await readBooking(uid)).status).toBe("accepted");
  expect(await readPaymentStatus(paymentId)).toBe("SUCCEEDED");
  expect(await readPaymentStatus(failedId)).toBe("FAILED");
});

test("a payment is confirmed also when the booker does not come back", async ({ page, run }) => {
  const eventType = await run.createPaidType({ name: "no return", time: "13:30" });
  // Only the callback of MONEI can tell the connector about this payment before the deadline.
  await page.route(`${readVariable("E2E_APP_URL")}/**`, (route) => route.abort());
  const { paymentId } = await run.bookAndPay(eventType, page);
  expect(await readPaymentStatus(paymentId)).toBe("SUCCEEDED");
});
