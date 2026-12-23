import { changeEventType, countWebhooks, readEventType } from "../scripts/calcom.ts";
import { readPanel, readPaymentsStatus } from "./support/settings.ts";
import { expect, test } from "./support/test.ts";

const priceLine = "MONEI · €10.00 · you get the payment link by email; pay within 2 hours";

// The sweep looks for drift one hour after the last look.
test.describe.configure({ timeout: 85 * 60_000 });

test("a drift check keeps one price line and the text of the merchant", async ({ run }) => {
  const edited = await run.createPaidType({ name: "text around the price", time: "16:00" });
  const removed = await run.createPaidType({ name: "price removed", time: "16:30" });
  expect((await readEventType(edited.id)).description).toBe(priceLine);
  await changeEventType(edited.id, {
    description: `Before.\n\n${priceLine}\n\nAfter.`,
    confirmationPolicy: { disabled: true },
  });
  await changeEventType(removed.id, { description: "Only my text." });

  // The text of `edited` does not show that its check was done, but the policy does.
  await expect
    .poll(async () => (await readEventType(edited.id)).confirmationPolicy, { timeout: 80 * 60_000, intervals: [60_000] })
    .toMatchObject({ type: "always" });
  await expect
    .poll(async () => (await readEventType(removed.id)).description, { timeout: 80 * 60_000, intervals: [60_000] })
    .toBe(`Only my text.\n\n${priceLine}`);
  expect((await readEventType(edited.id)).description).toBe(`Before.\n\n${priceLine}\n\nAfter.`);
});

test("an event type that gets seats is put back, and the page says why", async ({ run }) => {
  const { id, title } = await run.createPaidType({ name: "seats", time: "15:00" });
  await changeEventType(id, { seats: { seatsPerTimeSlot: 2, showAttendeeInfo: false, showAvailabilityCount: true } });

  await expect
    .poll(() => readPaymentsStatus(id), { timeout: 80 * 60_000, intervals: [60_000] })
    .toBe("stopped");
  expect(await readPanel("Event types")).toMatch(
    new RegExp(`${title}\\s+Turned off\\s+We turned payments off. MONEI payments do not work with event types that have seats.`),
  );
  expect(await readEventType(id)).toMatchObject({ description: "", confirmationPolicy: { disabled: true } });
  expect(await countWebhooks(id)).toBe(0);
});
