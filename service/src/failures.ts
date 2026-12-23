import { CalcomError } from "./calcom/errors.ts";
import { log } from "./log.ts";
import { isMoneiFailure } from "./monei/errors.ts";

/** Whether Cal.com or MONEI refused a call or did not answer: a failure outside of our code. */
export function isUpstreamFailure(error: unknown) {
  return error instanceof CalcomError || isMoneiFailure(error);
}

/**
 * A failure of work that is tried again. Work that stays undone has an alert of its own, so an outage of
 * Cal.com or MONEI raises none here.
 */
export function logFailure(event: string, ids: Record<string, string>, error: unknown) {
  log(isUpstreamFailure(error) ? "warning" : "critical", event, ids, error);
}
