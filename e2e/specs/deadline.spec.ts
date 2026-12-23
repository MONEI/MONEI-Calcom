import { isSlotFree, readBooking } from "../scripts/calcom.ts";
import { readPaymentStatus } from "../scripts/monei.ts";
import { readBookingText, waitForState } from "./support/settings.ts";
import { expect, test } from "./support/test.ts";

test("a booking that nobody pays is declined after the deadline, and its slot is free again", async ({ page, run }) => {
  // The deadline of the dev stack is 15 minutes, and the sweep comes every 5 minutes.
  test.setTimeout(30 * 60_000);
  const eventType = await run.createPaidType({ name: "unpaid", time: "10:00" });
  const { uid, payUrl, paymentId } = await run.bookWithLink(eventType);
  // Cal.com takes some seconds to hide the slot of a new booking.
  await expect.poll(() => isSlotFree(eventType.id, eventType.slots.first), { timeout: 45_000 }).toBe(false);
  expect(await readBookingText(eventType.title)).toMatch(/Waiting for the payment until .*\.[\s\S]*Open payment page/);

  await waitForState(uid, "closed_unpaid", { timeout: 25 * 60_000 });
  expect((await readBooking(uid)).status).toBe("rejected");
  expect(await readBookingText(eventType.title)).toContain("Not paid. The booking was declined or cancelled.");
  await expect.poll(() => isSlotFree(eventType.id, eventType.slots.first), { timeout: 30_000 }).toBe(true);
  expect(["CANCELED", "EXPIRED"]).toContain(await readPaymentStatus(paymentId));

  await page.goto(payUrl);
  await expect(page.getByRole("button", { name: /^pay\b/i })).toHaveCount(0);
});
