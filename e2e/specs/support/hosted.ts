import type { Page } from "@playwright/test";

/** A MONEI test card that asks for a 3D Secure challenge. */
const challengeCard = "4444444444444406";

/** Pays on the MONEI payment page and answers the test 3D Secure challenge. */
export async function payOnHostedPage(page: Page, { approve }: { approve: boolean }) {
  const card = page.frameLocator('iframe[title="monei_card_input"]');
  // The card field formats the number while it is typed, and drops digits that come too fast.
  await card.getByRole("textbox", { name: "Card number" }).pressSequentially(challengeCard, { delay: 120 });
  await card.getByRole("textbox", { name: /expiry date/i }).pressSequentially("1234", { delay: 120 });
  await card.getByRole("textbox", { name: "CVC" }).pressSequentially("123", { delay: 120 });
  await page.getByPlaceholder("Name on Card").fill("Test Booker");
  await page.getByRole("button", { name: /^pay\b/i }).click();
  await page
    .getByRole("button", { name: approve ? "Complete" : "Fail", exact: true })
    .click({ timeout: 45_000 });
}

/** The MONEI payment id in a payment page address (`/payments/<id>`). */
export function readPaymentId(url: string) {
  const [, segment, id] = new URL(url).pathname.split("/");
  if (segment !== "payments" || !id) throw new Error("This is not the address of a MONEI payment page");
  return id;
}
