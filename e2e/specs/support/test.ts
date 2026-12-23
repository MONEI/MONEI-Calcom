import { expect, type Page, test as base } from "@playwright/test";
import { book, type CalcomEventType, createEventType, deleteEventType, findSlots, host, readBooking } from "../../scripts/calcom.ts";
import { payOnHostedPage, readPaymentId } from "./hosted.ts";
import { disconnect, dismiss, findConnectorBooking, readPaymentsStatus, type RefundRule, saveSettings, turnOff, waitForState } from "./settings.ts";

/** The connector did not see the end of a booking in these states. */
const openStates = ["pending", "paid", "confirmed"];

type PaidType = CalcomEventType & { slots: { first: string; second: string } };

type Run = {
  /** A new event type without payments. */
  createEventType(name: string): Promise<CalcomEventType>;
  /** A new event type with payments on. `time`: see `findSlots`. */
  createPaidType(options: { name: string; time: string; refund?: RefundRule }): Promise<PaidType>;
  /** Books, and waits until the payment link is sent. */
  bookWithLink(eventType: PaidType): Promise<{ uid: string; payUrl: string; paymentId: string }>;
  /** Books, pays and waits for the confirmation. */
  bookAndPay(eventType: PaidType, page: Page): Promise<{ uid: string; paymentId: string }>;
  /** Has the clean-up cancel this booking too. */
  track(uid: string): void;
  /** Ends the connection, and returns the last message of the page. */
  disconnect(): Promise<string>;
};

/** After a disconnect the connector answers nothing more, and payments are off for every event type. */
type CleanUp = { isDisconnected: boolean };

/** The booking and every one that it was rescheduled to, also when the spec failed before `track`. */
async function listChain(uid: string): Promise<string[]> {
  const { rescheduledToUid } = await readBooking(uid);
  return [uid, ...(rescheduledToUid ? await listChain(rescheduledToUid) : [])];
}

/** Waits for the connector too: the webhook that tells it about the cancel goes with the event type. */
async function endBooking(uid: string, { isDisconnected }: CleanUp) {
  const { status, rescheduledToUid } = await readBooking(uid);
  if (["pending", "accepted"].includes(status) && !rescheduledToUid) await host.cancel(uid);
  if (isDisconnected) return;
  await expect
    .poll(async () => openStates.includes((await findConnectorBooking(uid))?.state ?? "none"), {
      timeout: 400_000,
      intervals: [3_000, 15_000],
    })
    .toBe(false);
}

async function removeEventType({ id, title }: CalcomEventType, { isDisconnected }: CleanUp) {
  const status = isDisconnected ? undefined : await readPaymentsStatus(id);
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
      let isDisconnected = false;

      const run: Run = {
        async createEventType(name) {
          const eventType = await createEventType(`E2E ${name} ${Date.now().toString(36)}`);
          eventTypes.push(eventType);
          return eventType;
        },
        async createPaidType({ name, time, refund = 0 }) {
          const eventType = await run.createEventType(name);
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
        async disconnect() {
          const report = await disconnect();
          isDisconnected = true;
          return report;
        },
      };
      await use(run);

      const chains = await Promise.allSettled(uids.map(listChain));
      const allUids = new Set(chains.flatMap((result) => (result.status === "fulfilled" ? result.value : [])));
      const ends = await Promise.allSettled([...allUids].map((uid) => endBooking(uid, { isDisconnected })));
      const removals = await Promise.allSettled(eventTypes.map((eventType) => removeEventType(eventType, { isDisconnected })));
      const problems = [...chains, ...ends, ...removals].flatMap((result) => (result.status === "rejected" ? [String(result.reason)] : []));
      if (problems.length > 0) throw new Error(`The clean-up is not complete:\n${problems.join("\n")}`);
    },
    { timeout: 900_000 },
  ],
});

export { expect };
