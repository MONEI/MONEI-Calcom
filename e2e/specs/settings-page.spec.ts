import { countWebhooks, readEventType } from "../scripts/calcom.ts";
import { readPanel, readPaymentsStatus, saveSettings, turnOff } from "./support/settings.ts";
import { expect, test } from "./support/test.ts";

test("the settings page turns payments on, changes the refund rule and puts the event type back", async ({ run }) => {
  const { id, title } = await run.createPaidType({ name: "settings", time: "15:30", refund: 24 });
  expect(await readPanel("Event types")).toMatch(new RegExp(`${title}\\s+On\\s+€10.00 .* Refund until 24 hours before the start`));
  expect((await readEventType(id)).confirmationPolicy).toMatchObject({ type: "always", blockUnconfirmedBookingsInBooker: true });
  expect(await countWebhooks(id)).toBe(1);

  expect(await saveSettings({ title, price: "12.50", refund: "none" })).toContain("€12.50");
  expect(await readPanel("Event types")).toMatch(new RegExp(`${title}\\s+On\\s+€12.50 .* No refund after a cancellation`));
  expect((await readEventType(id)).description).toContain("MONEI · €12.50 · ");

  expect(await saveSettings({ title, price: "10.00", refund: 0 })).toContain("Refund until the start");

  expect(await turnOff(title)).toContain(`Payments are off for “${title}”`);
  expect(await readPaymentsStatus(id)).toBeUndefined();
  expect(await readEventType(id)).toMatchObject({ description: "", confirmationPolicy: { disabled: true } });
  expect(await countWebhooks(id)).toBe(0);
});
