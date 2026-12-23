import { booker, host, readBooking } from "../scripts/calcom.ts";
import { readPaymentStatus } from "../scripts/monei.ts";
import { readBookingText, waitForState } from "./support/settings.ts";
import { expect, test } from "./support/test.ts";

test("a cancel after the refund cutoff keeps the payment", async ({ page, run }) => {
  // The slot is less than 720 hours ahead, so the cutoff is over already.
  const eventType = await run.createPaidType({ name: "late cancel", time: "10:30", refund: 720 });
  const { uid, paymentId } = await run.bookAndPay(eventType, page);

  await booker.cancel(uid);
  await waitForState(uid, "cancelled_kept");
  expect((await readBooking(uid)).status).toBe("cancelled");
  expect(await readBookingText(eventType.title)).toContain("Cancelled. No refund, by your refund rule.");
  expect(await readPaymentStatus(paymentId)).toBe("SUCCEEDED");
});

test("a cancel by the host in time pays the booker back", async ({ page, run }) => {
  const eventType = await run.createPaidType({ name: "host cancel", time: "11:00" });
  const { uid, paymentId } = await run.bookAndPay(eventType, page);

  await host.cancel(uid);
  await waitForState(uid, "cancelled_refunded");
  await expect.poll(() => readPaymentStatus(paymentId), { timeout: 60_000 }).toBe("REFUNDED");
});
