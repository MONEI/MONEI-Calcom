import type { Connection } from "../db/connections.ts";
import { fail, respondNoContent } from "../http/respond.ts";
import type { AppContext } from "./context.ts";

type SessionHandler = (
  request: Request,
  ctx: AppContext,
  connection: Connection,
  param: string,
) => Promise<Response>;

/** Runs `handler` for the session's connection; a missing session or a disconnected connection gets 401. */
export function requireSession(handler: SessionHandler) {
  return async (request: Request, ctx: AppContext, param: string) => {
    const connectionId = await ctx.sessions.readSessionCookie(request.headers.get("cookie"));
    const connection = connectionId ? await ctx.connections.get(connectionId) : undefined;
    if (!connection || connection.disconnectedAt !== undefined) return fail(401, "Sign in again.");
    return handler(request, ctx, connection, param);
  };
}

/** Needs no session, so that an expired one can end too. */
export async function signOut(_request: Request, ctx: AppContext) {
  return respondNoContent({ "set-cookie": ctx.sessions.buildSignOutCookie() });
}
