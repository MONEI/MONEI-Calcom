import { receiveConnectCallback } from "../connect/callback.ts";
import { startConnect } from "../connect/start.ts";
import { receiveCalcomCallback, startCalcomSignIn } from "../handlers/calcomOauth.ts";
import { receiveCalcomWebhook } from "../handlers/calcomWebhook.ts";
import { disconnectConnection, readConnection, updateMoneiKey } from "../handlers/connection.ts";
import type { AppContext } from "../handlers/context.ts";
import { receiveMoneiCallback } from "../handlers/moneiCallback.ts";
import { retryPayment, showReturnPage } from "../handlers/pay.ts";
import { requireSession, signOut } from "../handlers/session.ts";
import { disableEventType, enableEventType, listBookings, listEventTypes } from "../handlers/settings.ts";
import { fail } from "../http/respond.ts";
import { isSameOrigin } from "../http/writeGuard.ts";

export type Router = (request: Request) => Promise<Response>;
/** `param` is the path segment a `:name` pattern segment matched; empty for a fixed path. */
type Handler = (request: Request, ctx: AppContext, param: string) => Promise<Response>;
type Route = { handle: Handler; isGuarded: boolean };

const allowAnyOrigin = (handle: Handler): Route => ({ handle, isGuarded: false });
const requireSameOrigin = (handle: Handler): Route => ({ handle, isGuarded: true });

// A `:name` segment matches one non-empty path segment; a pattern has at most one.
const routes: [pattern: string, methods: Partial<Record<string, Route>>][] = [
  ["/api/oauth/calcom/start", { GET: allowAnyOrigin(startCalcomSignIn) }],
  ["/api/oauth/calcom/callback", { GET: allowAnyOrigin(receiveCalcomCallback) }],
  ["/api/connect/start", { POST: requireSameOrigin(requireSession(startConnect)) }],
  // Authenticated by the state and its nonce cookie.
  ["/api/connect/callback", { GET: allowAnyOrigin(receiveConnectCallback) }],
  ["/api/session", { DELETE: requireSameOrigin(signOut) }],
  [
    "/api/connection",
    {
      GET: allowAnyOrigin(requireSession(readConnection)),
      DELETE: requireSameOrigin(requireSession(disconnectConnection)),
    },
  ],
  ["/api/connection/key", { PUT: requireSameOrigin(requireSession(updateMoneiKey)) }],
  ["/api/event-types", { GET: allowAnyOrigin(requireSession(listEventTypes)) }],
  [
    "/api/event-types/:id",
    {
      PUT: requireSameOrigin(requireSession(enableEventType)),
      DELETE: requireSameOrigin(requireSession(disableEventType)),
    },
  ],
  ["/api/bookings", { GET: allowAnyOrigin(requireSession(listBookings)) }],
  // Authenticated by the Cal.com signature.
  ["/api/webhooks/calcom/:connectionId", { POST: allowAnyOrigin(receiveCalcomWebhook) }],
  // Trusts only the payment that is read with the connection's key.
  ["/api/callbacks/monei/:connectionId", { POST: allowAnyOrigin(receiveMoneiCallback) }],
  // For the booker, who has no session: the connection and the uid name one booking.
  ["/api/pay/:connectionId/return", { GET: allowAnyOrigin(showReturnPage) }],
  ["/api/pay/:connectionId/retry", { POST: requireSameOrigin(retryPayment) }],
];

function matchRoute(path: string) {
  const segments = path.split("/");
  for (const [pattern, methods] of routes) {
    const parts = pattern.split("/");
    if (parts.length !== segments.length) continue;
    let param = "";
    const isMatch = parts.every((part, index) => {
      const segment = segments[index] ?? "";
      if (!part.startsWith(":")) return part === segment;
      param = segment;
      return segment !== "";
    });
    if (isMatch) return { pattern, methods, param };
  }
  return undefined;
}

/** The route pattern a path matches, such as `/api/callbacks/monei/:connectionId`: a log names it, never the raw path. */
export function readRoutePattern(path: string) {
  return matchRoute(path)?.pattern;
}

export function createRouter(ctx: AppContext): Router {
  return async (request) => {
    const match = matchRoute(new URL(request.url).pathname);
    if (!match) return new Response("Not found", { status: 404 });
    const route = match.methods[request.method];
    if (!route) return fail(405, "Method not allowed.");
    // Checked before the body and the session are read.
    if (route.isGuarded && !isSameOrigin(request, ctx.env.PUBLIC_BASE_URL)) return fail(403, "Forbidden.");
    return route.handle(request, ctx, match.param);
  };
}
