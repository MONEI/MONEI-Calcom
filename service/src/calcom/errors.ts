/**
 * - `reconnect`: the grant is gone; only a new Cal.com sign-in helps.
 * - `retryable`: an outage, a rate limit or a held token lock; the same call may work later.
 * - `refused`: Cal.com said no; the same call fails again.
 * - `notFound`: the booking, event type or webhook does not exist.
 */
export type CalcomErrorKind = "reconnect" | "retryable" | "refused" | "notFound";

/** A Cal.com failure, reduced to what callers act on. Never holds the response body or headers. */
export class CalcomError extends Error {
  override name = "CalcomError";
  /** HTTP status; absent for a timeout, a network failure or a held token lock. */
  readonly status?: number;
  readonly kind: CalcomErrorKind;

  constructor(details: { status?: number; kind: CalcomErrorKind }) {
    super(`Cal.com request failed (${details.status ?? "no response"}, ${details.kind})`);
    this.status = details.status;
    this.kind = details.kind;
  }
}

export function isCalcomNotFound(error: unknown) {
  return error instanceof CalcomError && error.kind === "notFound";
}

/** Cal.com's answer is final: the same call fails again. A read tells why. */
export function isCalcomRefusal(error: unknown): error is CalcomError {
  return error instanceof CalcomError && (error.kind === "refused" || error.kind === "notFound");
}
