import { randomBytes } from "node:crypto";

const styles = `
*, *::before, *::after { box-sizing: border-box; }
body {
    margin: 0;
    min-height: 100vh;
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 24px 16px;
    background: #f3f3f3;
    color: #0a0a0a;
    font: 15px/1.5 -apple-system, BlinkMacSystemFont, 'Segoe UI', Helvetica, Arial, sans-serif;
}
.card {
    width: 100%;
    max-width: 440px;
    padding: 40px 32px 32px;
    background: #fff;
    border: 1px solid #e5e5e5;
    border-radius: 20px;
    box-shadow: 0 4px 12px rgba(10, 10, 10, .06);
    text-align: center;
}
h1 { margin: 0 0 16px; font-size: 22px; line-height: 1.3; font-weight: 600; }
p { margin: 0; color: #5e5e5e; }
p + p { margin-top: 12px; }
form { margin: 0; }
p + form { margin-top: 16px; }
.button {
    padding: 12px 32px;
    border-radius: 999px;
    background: #65427e;
    color: #fafafa;
    border: 0;
    font: inherit;
    font-weight: 600;
    cursor: pointer;
}
a.button { display: inline-block; margin-top: 16px; text-decoration: none; }
.button:hover, .button:focus-visible { background: #74558b; }
.button:focus-visible { outline: 2px solid #65427e; outline-offset: 2px; }
`;

export function escapeHtml(text: string) {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

/**
 * A standalone page with a nonce for its inline styles and no script. `title` is plain text;
 * `body` is HTML the caller escaped. `formAction` is the CSP form-action list.
 */
export function renderHtmlPage({
  lang,
  title,
  body,
  status,
  formAction,
  referrerPolicy = "no-referrer",
}: {
  lang: string;
  title: string;
  body: string;
  status: number;
  formAction: string;
  referrerPolicy?: "no-referrer" | "same-origin";
}) {
  const nonce = randomBytes(18).toString("base64");
  return new Response(
    `<!doctype html>
<html lang="${lang}">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="robots" content="noindex, nofollow">
  <title>${escapeHtml(title)}</title>
  <style nonce="${nonce}">${styles}</style>
</head>
<body>
  ${body}
</body>
</html>`,
    {
      status,
      headers: {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
        "referrer-policy": referrerPolicy,
        "content-security-policy": `default-src 'none'; style-src 'nonce-${nonce}'; form-action ${formAction}; frame-ancestors 'none'; base-uri 'none'`,
        "x-content-type-options": "nosniff",
      },
    },
  );
}
