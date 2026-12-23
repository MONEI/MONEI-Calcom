import { expect } from "@playwright/test";
import { readApp, runOnSettingsPage } from "../../scripts/merchant.ts";

type ConnectorBooking = {
  uid: string;
  state: string;
  linkSentAt?: number;
  payUrl?: string;
  isRefunding: boolean;
  failedRefunds: string[];
};
type ConnectorEventType = { id: number; payments?: { status: string } };

export type RefundRule = number | "none";

export async function findConnectorBooking(uid: string) {
  const { bookings } = await readApp<{ bookings: ConnectorBooking[] }>("/api/bookings");
  return bookings.find((booking) => booking.uid === uid);
}

export async function readPaymentsStatus(eventTypeId: number) {
  const { eventTypes } = await readApp<{ eventTypes: ConnectorEventType[] }>("/api/event-types");
  return eventTypes.find(({ id }) => id === eventTypeId)?.payments?.status;
}

export async function waitForState(uid: string, state: string, { timeout = 60_000 } = {}) {
  await expect
    .poll(async () => (await findConnectorBooking(uid))?.state, { timeout, intervals: [3_000, 8_000] })
    .toBe(state);
}

/** Turns payments on, or saves other settings when they are on. Returns what the page then says about the type. */
export function saveSettings(settings: { title: string; price: string; refund: RefundRule }) {
  return runOnSettingsPage(async ({ title, price, refund }) => {
    async function waitFor<T>(what: string, find: () => T | null | undefined | false) {
      for (let tries = 0; tries < 200; tries += 1) {
        const found = find();
        if (found) return found;
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
      throw new Error(`not there after 40 s: ${what}`);
    }
    const findItem = () => document.querySelector<HTMLElement>(`li[aria-label="${title}"]`);
    const findButton = (name: string) =>
      [...(findItem()?.querySelectorAll("button") ?? [])].find((button) => button.textContent === name);
    const open = await waitFor("the event type", () => findButton("Turn on payments") ?? findButton("Settings"));
    open.click();
    const form = await waitFor("the form", () => findItem()?.querySelector("form"));
    form.querySelector<HTMLInputElement>('input[name="amount"]')!.value = price;
    form.querySelector<HTMLInputElement>(`input[name="refund"][value="${refund === "none" ? "none" : "hours"}"]`)!.click();
    if (refund !== "none") form.querySelector<HTMLInputElement>('input[name="hours"]')!.value = String(refund);
    form.requestSubmit();
    await waitFor("the saved settings", () => {
      const failure = document.querySelector('.messages [role="alert"]')?.textContent;
      if (failure) throw new Error(failure);
      return !findItem()?.querySelector("form") && findButton("Turn off");
    });
    return findItem()!.innerText;
  }, settings);
}

/** Presses "Turn off" and returns the message of the page. */
export function turnOff(title: string) {
  return runOnSettingsPage(async (name) => {
    for (let tries = 0; tries < 300; tries += 1) {
      const item = document.querySelector<HTMLElement>(`li[aria-label="${name}"]`);
      const button = [...(item?.querySelectorAll("button") ?? [])].find(({ textContent }) => textContent === "Turn off");
      const message = document.querySelector(".messages")?.textContent ?? "";
      if (message.includes("Payments are off")) return message;
      if (document.querySelector('.messages [role="alert"]')?.textContent) throw new Error(message);
      if (button && message === "") button.click();
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    throw new Error("payments are not off after 60 s");
  }, title);
}

/** Disconnects, and returns the last message of the page. Then only a new sign-in by hand opens it again. */
export function disconnect() {
  return runOnSettingsPage(async () => {
    const press = (name: string) =>
      [...document.querySelectorAll("button")]
        .find((button) => button.textContent === name && !button.closest("[hidden]") && button.ariaDisabled !== "true")
        ?.click();
    for (let tries = 0; tries < 300; tries += 1) {
      const report = document.querySelector<HTMLElement>('div[role="status"]')?.innerText;
      // The same place says that the session has ended.
      if (report && !report.startsWith("You are disconnected.")) throw new Error(report);
      if (report) return report;
      press("Disconnect");
      press("Yes, disconnect");
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    throw new Error("not disconnected after 60 s");
  }, undefined);
}

/** Removes the message of an event type that the connector turned off itself. */
export function dismiss(title: string) {
  return runOnSettingsPage(async (name) => {
    for (let tries = 0; tries < 150; tries += 1) {
      const item = document.querySelector<HTMLElement>(`li[aria-label="${name}"]`);
      const button = [...(item?.querySelectorAll("button") ?? [])].find(({ textContent }) => textContent === "Dismiss");
      if (button?.getAttribute("aria-disabled") === "true") break;
      button?.click();
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    await new Promise((resolve) => setTimeout(resolve, 3_000));
  }, title);
}

/** What "Recent bookings" says about the only booking of an event type. */
export function readBookingText(title: string) {
  return runOnSettingsPage(async (name) => {
    for (let tries = 0; tries < 150; tries += 1) {
      const panel = document.querySelector('section[aria-label="Recent bookings"]');
      const item = [...(panel?.querySelectorAll("li") ?? [])].find((entry) => entry.querySelector("strong")?.textContent === name);
      if (item) return item.innerText;
      [...(panel?.querySelectorAll("button") ?? [])].find(({ textContent }) => textContent?.startsWith("Show all"))?.click();
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    throw new Error("the booking is not there after 30 s");
  }, title);
}

/** The text of a panel of the settings page, once its list is there. */
export function readPanel(name: string) {
  return runOnSettingsPage(async (label) => {
    for (let tries = 0; tries < 150; tries += 1) {
      const panel = document.querySelector<HTMLElement>(`section[aria-label="${label}"]`);
      if (panel && !panel.innerText.includes("Loading your")) return panel.innerText;
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    throw new Error(`no panel "${label}" after 30 s`);
  }, name);
}
