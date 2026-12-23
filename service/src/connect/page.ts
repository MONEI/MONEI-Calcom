import { escapeHtml, renderHtmlPage } from "../http/page.ts";

const titles = {
  connected: "MONEI is connected",
  failed: "MONEI could not complete this connection",
  refused: "MONEI was not connected",
};

export type ConnectOutcome = {
  state: keyof typeof titles;
  status: number;
  messages: string[];
};

/**
 * The page the broker redirects back to. It links to the settings page instead of redirecting: a
 * redirect that began on the broker's site would arrive without the SameSite=Strict session cookie.
 */
export function renderConnectPage({ state, status, messages }: ConnectOutcome, publicBaseUrl: string) {
  const title = titles[state];
  const paragraphs = messages.map((message) => `<p>${escapeHtml(message)}</p>`).join("");
  return renderHtmlPage({
    lang: "en",
    title: `${title} · MONEI for Cal.com`,
    body: `<main class="card" data-state="${state}">
    <h1>${escapeHtml(title)}</h1>
    <div role="status">${paragraphs}</div>
    <a class="button" href="${escapeHtml(`${publicBaseUrl}/`)}">Back to MONEI for Cal.com</a>
  </main>`,
    status,
    formAction: "'none'",
  });
}
