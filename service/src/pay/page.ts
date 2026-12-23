import { escapeHtml, renderHtmlPage } from "../http/page.ts";
import type { PageLanguage } from "../language.ts";
import { payButtons, payTexts, type ShownPage } from "./messages.ts";

const statuses: Partial<Record<ShownPage, number>> = { unknown: 404, unavailable: 503 };

/** The addresses of our own pages are relative: both are in `/api/pay/:connectionId/`. */
function renderAction(page: ShownPage, language: PageLanguage, { uid, payUrl }: { uid: string; payUrl?: string }) {
  const buttons = payButtons[language];
  const query = `uid=${encodeURIComponent(uid)}`;
  if (page === "pay" && payUrl !== undefined) {
    return `<a class="button" href="${escapeHtml(payUrl)}">${escapeHtml(buttons.pay)}</a>`;
  }
  if (page === "retry") {
    return `<form method="post" action="retry?${query}"><button class="button" type="submit">${escapeHtml(buttons.retry)}</button></form>`;
  }
  if (page === "processing" || page === "unavailable") {
    return `<a class="button" href="return?${query}">${escapeHtml(buttons.reload)}</a>`;
  }
  return "";
}

/** A page for the booker. `payUrl`: the MONEI page of the current payment. */
export function renderPayPage(page: ShownPage, language: PageLanguage, visit: { uid: string; payUrl?: string }) {
  const { title, message } = payTexts[language][page];
  const isRetry = page === "retry";
  return renderHtmlPage({
    lang: language,
    title,
    body: `<main class="card" data-state="${page}">
    <h1>${escapeHtml(title)}</h1>
    <p role="status">${escapeHtml(message)}</p>
    ${renderAction(page, language, visit)}
  </main>`,
    status: statuses[page] ?? 200,
    // Browsers apply `form-action` also to the redirect that answers the form, and the MONEI page can be
    // on the merchant's own domain.
    formAction: isRetry ? "'self' https:" : "'none'",
    // With `no-referrer` a browser sends the form with `Origin: null`, which the router refuses.
    referrerPolicy: isRetry ? "same-origin" : "no-referrer",
  });
}
