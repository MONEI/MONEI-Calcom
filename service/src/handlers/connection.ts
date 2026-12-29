import { z } from "zod";
import { CalcomError } from "../calcom/errors.ts";
import { attachMoneiKey } from "../connection/moneiKey.ts";
import type { Connection } from "../db/connections.ts";
import { fail, failUpstream, readBody, respondJson, respondOutcome } from "../http/respond.ts";
import { isUpstreamFailure } from "../failures.ts";
import { log } from "../log.ts";
import { readPastedKeyMode } from "../monei/credentials.ts";
import { MoneiAuthError } from "../monei/errors.ts";
import { type AppContext, createRequestDeadline } from "./context.ts";

const moneiKeyInput = z.strictObject({ moneiKey: z.string().trim().min(1).max(512) });

async function checkMoneiKey(
  ctx: AppContext,
  { connectionId, moneiKey }: Connection,
): Promise<"missing" | "ok" | "refused" | "unknown"> {
  if (moneiKey === undefined) return "missing";
  try {
    await (await ctx.openMoneiFor({ moneiKey }, createRequestDeadline())).getAllowed();
    return "ok";
  } catch (error) {
    if (error instanceof MoneiAuthError) return "refused";
    log("warning", "monei_key_check_failed", { connectionId }, error);
    return "unknown";
  }
}

/** No key, secret or ciphertext leaves this view. */
export async function readConnection(_request: Request, ctx: AppContext, connection: Connection) {
  return respondJson({
    connectionId: connection.connectionId,
    calcomEmail: connection.calcomEmail,
    status: connection.status,
    moneiAccountId: connection.moneiAccountId,
    mode: connection.mode,
    moneiKey: await checkMoneiKey(ctx, connection),
  });
}

/** Stores a pasted MONEI key. */
export async function updateMoneiKey(request: Request, ctx: AppContext, { connectionId }: Connection) {
  const input = await readBody(request, moneiKeyInput);
  if (!input) return fail(400, "Enter a MONEI API key.");
  const { moneiKey } = input;
  const mode = readPastedKeyMode(moneiKey);
  if (!mode) return fail(400, "Use a MONEI API key that starts with pk_test_ or pk_live_.");
  try {
    const { refusal } = await attachMoneiKey(ctx, { connectionId, moneiKey, mode }, createRequestDeadline());
    return respondOutcome(refusal);
  } catch (error) {
    return failUpstream("monei_key_update_failed", { connectionId }, error);
  }
}

/**
 * Disconnects and puts every event type back. The connection keeps its tokens and its MONEI key, and the
 * sweep goes on with what it still owes. `unfinished` has the titles of the event types that are not back
 * yet; without access to Cal.com (`needsReconnect`) they stay so until the merchant changes them.
 */
export async function disconnectConnection(_request: Request, ctx: AppContext, { connectionId }: Connection) {
  // First: from now on no setup can start, and the sweep restores each type that this run does not get to.
  await ctx.connections.disconnect(connectionId);

  const deadline = createRequestDeadline();
  const unfinished: string[] = [];
  let hasLostAccess = false;
  // One after the other, so that they share one refresh of the access token.
  for (const { eventTypeId, title } of await ctx.eventTypes.list(connectionId)) {
    try {
      const refusal = await ctx.eventTypeSetup.disable({ connectionId, eventTypeId }, deadline);
      if (refusal) unfinished.push(title);
    } catch (error) {
      log(isUpstreamFailure(error) ? "warning" : "error", "disconnect_restore_failed", { connectionId, eventTypeId: String(eventTypeId) }, error);
      unfinished.push(title);
      if (error instanceof CalcomError && error.kind === "reconnect") hasLostAccess = true;
    }
  }
  return respondJson({ unfinished, needsReconnect: hasLostAccess }, 200, { "set-cookie": ctx.sessions.buildSignOutCookie() });
}
