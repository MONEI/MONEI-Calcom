import type { z } from "zod";
import { CalcomError } from "../calcom/errors.ts";
import { isUpstreamFailure } from "../failures.ts";
import { log } from "../log.ts";
import type { Refusal } from "../refusal.ts";

export function respondJson(value: unknown, status = 200, headers: Record<string, string> = {}) {
  return Response.json(value, { status, headers: { "cache-control": "no-store", ...headers } });
}

export function respondNoContent(headers: Record<string, string> = {}) {
  return new Response(null, { status: 204, headers: { "cache-control": "no-store", ...headers } });
}

export function fail(status: number, error: string) {
  return respondJson({ error }, status);
}

/** Of a change that the merchant asked for. */
export function respondOutcome(refusal: Refusal | undefined) {
  return refusal ? fail(refusal.status, refusal.error) : respondNoContent();
}

export async function readBody<Schema extends z.ZodType>(request: Request, schema: Schema) {
  return schema.safeParse(await request.json().catch(() => undefined)).data;
}

/**
 * A Cal.com or MONEI failure that the route did not turn into a refusal. The merchant can try
 * again; a transient failure must never read as a wrong key.
 */
export function failUpstream(event: string, ids: Record<string, string | undefined>, error: unknown) {
  if (!isUpstreamFailure(error)) throw error;
  log("warning", event, ids, error);
  if (error instanceof CalcomError) {
    if (error.kind === "retryable") return fail(503, "Cal.com is not available right now. Try again later.");
    if (error.kind === "reconnect") return fail(409, "Cal.com access has ended. Sign in with Cal.com again.");
    return fail(502, "Cal.com gave an unexpected answer. Try again later.");
  }
  return fail(502, "MONEI is not available right now. Try again later.");
}
