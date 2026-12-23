import { expect, type Page, test as base } from "@playwright/test";
import { book, type CalcomEventType, createEventType, deleteEventType, findSlots, host, readBooking } from "../../scripts/calcom.ts";
import { payOnHostedPage, readPaymentId } from "./hosted.ts";
import { dismiss, findConnectorBooking, readPaymentsStatus, type RefundRule, saveSettings, turnOff, waitForState } from "./settings.ts";

/** The connector still has work on a booking in these states. */
const openStates = ["pending", "paid"];

type PaidType = CalcomEventType & { slots: { first: string; second: string } };

type Run = {
  /** A new event type with payments on. `time`: see `findSlots`. */
  createPaidType(options: { name: string; time: string; refund?: RefundRule }): Promise<PaidType>;
  /** Books, and waits until the payment link is sent. */
  bookWithLink(eventType: PaidType): Promise<{ uid: string; payUrl: string; paymentId: string }>;
  /** Books, pays and waits for the confirmation. */
  bookAndPay(eventType: PaidType, page: Page): Promise<{ uid: string; paymentId: string }>;
  /** Has the clean-up cancel this booking too. */
  track(uid: string): void;
};

async function endBooking(uid: string) {
  const { status, rescheduledToUid } = await readBooking(uid);
  if (["pending", "accepted"].includes(status) && !rescheduledToUid) await host.cancel(uid);
  await expect
    .poll(async () => openStates.includes((await findConnectorBooking(uid))?.state ?? "none"), {
      timeout: 400_000,
      intervals: [3_000, 15_000],
    })
    .toBe(false);
}

async function removeEventType({ id, title }: CalcomEventType) {
  const status = await readPaymentsStatus(id);
  if (status !== undefined) {
    await (status === "stopped" ? dismiss(title) : turnOff(title)).catch(() => undefined);
    await expect.poll(() => readPaymentsStatus(id), { timeout: 400_000, intervals: [3_000, 15_000] }).toBeUndefined();
  }
  await deleteEventType(id);
}

export const test = base.extend<{ run: Run }>({
  run: [
    // oxlint-disable-next-line no-empty-pattern -- Playwright reads the fixtures that this one needs from the pattern.
    async ({}, use) => {
      const eventTypes: CalcomEventType[] = [];
      const uids: string[] = [];

      const run: Run = {
        async createPaidType({ name, time, refund = 0 }) {
          const eventType = await createEventType(`E2E ${name} ${Date.now().toString(36)}`);
          eventTypes.push(eventType);
          await saveSettings({ title: eventType.title, price: "10.00", refund });
          return { ...eventType, slots: await findSlots(eventType.id, time) };
        },
        async bookWithLink({ id, slots }) {
          const { uid } = await book(id, slots.first);
          uids.push(uid);
          console.log(`${new Date().toISOString()} booked ${uid}`);
          await expect
            .poll(async () => (await findConnectorBooking(uid))?.linkSentAt, { timeout: 60_000, intervals: [3_000] })
            .toBeDefined();
          const payUrl = (await findConnectorBooking(uid))?.payUrl;
          if (!payUrl) throw new Error("The connector shows no payment page for the booking");
          return { uid, payUrl, paymentId: readPaymentId(payUrl) };
        },
        async bookAndPay(eventType, page) {
          const { uid, payUrl, paymentId } = await run.bookWithLink(eventType);
          await page.goto(payUrl);
          await payOnHostedPage(page, { approve: true });
          await waitForState(uid, "confirmed", { timeout: 90_000 });
          expect((await readBooking(uid)).status).toBe("accepted");
          return { uid, paymentId };
        },
        track: (uid) => uids.push(uid),
      };
      await use(run);

      const ends = await Promise.allSettled(uids.map(endBooking));
      const removals = await Promise.allSettled(eventTypes.map(removeEventType));
      const failures = [...ends, ...removals].filter(({ status }) => status === "rejected");
      if (failures.length > 0) throw new AggregateError(failures.map((failure) => (failure as PromiseRejectedResult).reason));
    },
    { timeout: 900_000 },
  ],
});

export { expect };
