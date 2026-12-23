import { randomBytes } from "node:crypto";
import { createCalcomClient } from "../calcom/client.ts";
import { CalcomError } from "../calcom/errors.ts";
import type { Deadline } from "../deadline.ts";
import type { Env } from "../env.ts";
import { createNonce } from "../http/nonceCookie.ts";
import { escapeHtml, renderHtmlPage } from "../http/page.ts";
import { consumeRedirect } from "../http/redirect.ts";
import { log } from "../log.ts";
import { type AppContext, createRequestDeadline } from "./context.ts";

const SCOPES = ["PROFILE_READ", "EVENT_TYPE_READ", "EVENT_TYPE_WRITE", "BOOKING_READ", "BOOKING_WRITE"];

type SignInOutcome = { connectionId: string } | { status: number; message: string };

// Cal.com compares it with the registered URI as text, also on the code exchange.
function buildRedirectUri(env: Env) {
  return `${env.PUBLIC_BASE_URL}/api/oauth/calcom/callback`;
}

/** Sends the browser to Cal.com's consent page. */
export async function startCalcomSignIn(_request: Request, ctx: AppContext) {
  const state = randomBytes(32).toString("base64url");
  const { nonceHash, cookie } = createNonce("calcom", state);
  await ctx.connectStates.create(state, { kind: "calcom", nonceHash });

  const query = new URLSearchParams({
    client_id: ctx.env.CALCOM_CLIENT_ID,
    redirect_uri: buildRedirectUri(ctx.env),
    state,
    scope: SCOPES.join(" "),
  });
  return new Response(null, {
    status: 302,
    headers: {
      location: `${ctx.env.CALCOM_APP_URL}/auth/oauth2/authorize?${query}`,
      "cache-control": "no-store",
      "set-cookie": cookie,
    },
  });
}

/**
 * The end of a sign-in is a page with a link, not a redirect: a redirect that began on Cal.com's
 * site would arrive without the new SameSite=Strict session cookie.
 */
function renderSignInPage(env: Env, outcome: SignInOutcome) {
  const isSignedIn = "connectionId" in outcome;
  const title = isSignedIn ? "You are signed in with Cal.com" : "The Cal.com sign-in did not finish";
  const message = isSignedIn ? "Go on to set up payments for your event types." : outcome.message;
  const [path, label] = isSignedIn ? ["/", "Continue"] : ["/api/oauth/calcom/start", "Try again"];
  return renderHtmlPage({
    lang: "en",
    title: `${title} · MONEI for Cal.com`,
    body: `<main class="card" data-state="${isSignedIn ? "connected" : "failed"}">
    <h1>${escapeHtml(title)}</h1>
    <p role="status">${escapeHtml(message)}</p>
    <a class="button" href="${escapeHtml(`${env.PUBLIC_BASE_URL}${path}`)}">${label}</a>
  </main>`,
    status: isSignedIn ? 200 : outcome.status,
    formAction: "'none'",
  });
}

async function completeSignIn(ctx: AppContext, code: string, deadline: Deadline): Promise<SignInOutcome> {
  const oauth = await ctx.openCalcomOauth(deadline);
  const tokens = await oauth.exchangeCode({ code, redirectUri: buildRedirectUri(ctx.env) });
  const me = await createCalcomClient({
    baseUrl: ctx.env.CALCOM_API_URL,
    tokens,
    deadline,
    // The pair is seconds old and not stored yet: a 401 on it is a refusal, not an expiry.
    refreshTokens: () => Promise.reject(new CalcomError({ status: 401, kind: "refused" })),
  }).getMe();

  const signedIn = await ctx.connections.signIn({
    calcomUserId: me.id,
    calcomEmail: me.email,
    locale: me.locale,
    accessToken: await ctx.secrets.encrypt(tokens.accessToken),
    refreshToken: await ctx.secrets.encrypt(tokens.refreshToken),
    webhookSecret: await ctx.secrets.encrypt(randomBytes(32).toString("base64url")),
  });
  if (signedIn === "purging") {
    return { status: 409, message: "Your earlier connection is being deleted. Try again in a minute." };
  }
  return signedIn;
}

function readSignInFailure(error: unknown): SignInOutcome {
  if (!(error instanceof CalcomError)) {
    log("error", "calcom_sign_in_failed", {}, error);
    return { status: 500, message: "Could not save the connection. Sign in with Cal.com again." };
  }
  // Here `reconnect` means a used or expired code. It says nothing about a stored grant.
  if (error.kind === "reconnect") {
    return { status: 400, message: "The Cal.com sign-in expired or was already used. Sign in again." };
  }
  log("warning", "calcom_sign_in_failed", {}, error);
  if (error.kind === "retryable") {
    return { status: 503, message: "Cal.com is not available right now. Try again later." };
  }
  return { status: 502, message: "Cal.com refused the sign-in. Try again later." };
}

/** Cal.com's redirect back. */
export async function receiveCalcomCallback(request: Request, ctx: AppContext) {
  const deadline = createRequestDeadline();
  const redirect = await consumeRedirect(request, ctx, "calcom");
  if ("check" in redirect) {
    return renderSignInPage(
      ctx.env,
      redirect.check === "invalid"
        ? { status: 400, message: "This sign-in link is invalid." }
        : { status: 403, message: "This sign-in link is expired, already used, or belongs to another browser." },
    );
  }

  const { code, isDenied, clearCookie } = redirect;
  const outcome: SignInOutcome =
    code === undefined
      ? {
          status: 400,
          message: isDenied ? "Cal.com access was denied." : "Cal.com could not authorize this connection.",
        }
      : await completeSignIn(ctx, code, deadline).catch(readSignInFailure);

  const response = renderSignInPage(ctx.env, outcome);
  response.headers.append("set-cookie", clearCookie);
  if ("connectionId" in outcome) {
    response.headers.append("set-cookie", await ctx.sessions.createSessionCookie(outcome.connectionId));
  }
  return response;
}
