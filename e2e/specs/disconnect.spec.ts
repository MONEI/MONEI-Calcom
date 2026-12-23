import { booker, changeEventType, countWebhooks, findSlots, readBooking, readEventType } from "../scripts/calcom.ts";
import { readPaymentStatus } from "../scripts/monei.ts";
import { saveSettings } from "./support/settings.ts";
import { expect, test } from "./support/test.ts";

test.skip(process.env.E2E_DISCONNECT !== "1", "It ends the connection: a person must sign in and connect again.");

test("a disconnect puts the event type back, and a paid booking keeps its refund rule", async ({ page, run }) => {
  test.setTimeout(90 * 60_000);
  const eventType = await run.createEventType("disconnect");
  const { id, title } = eventType;
  // The connector looks once an hour at a booking of the next 48 hours, and once a day at a later one. So this
  // comes first: on a day without such a slot, nothing is changed or disconnected.
  const slots = await findSlots(id, "14:00", { daysAhead: 1, withinHours: 48 });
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

  const { uid, paymentId } = await run.bookAndPay({ ...eventType, slots }, page);

  expect(await run.disconnect()).toContain("You are disconnected. Your event types are back as they were.");
  expect(await readEventType(id)).toMatchObject({ description, confirmationPolicy });
  expect(await countWebhooks(id)).toBe(0);
  expect((await readBooking(uid)).status).toBe("accepted");

  await booker.cancel(uid);
  await expect
    .poll(() => readPaymentStatus(paymentId), { timeout: 75 * 60_000, intervals: [60_000] })
    .toBe("REFUNDED");
});
