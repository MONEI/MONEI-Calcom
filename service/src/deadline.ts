/** The default cap of one call, to Cal.com and to MONEI. */
const MAX_CALL_MS = 8_000;
const RESPONSE_RESERVE_MS = 1_000;

export class Deadline {
  private readonly endsAt: number;

  constructor(budgetMs: number) {
    this.endsAt = performance.now() + budgetMs;
  }

  get remainingMs() {
    return Math.max(0, this.endsAt - performance.now());
  }

  /** Aborts after `maxCallMs` or when the request deadline (less a reserve for the response) is reached. */
  createSignal(maxCallMs = MAX_CALL_MS): AbortSignal {
    const timeoutMs = Math.floor(Math.min(maxCallMs, this.remainingMs - RESPONSE_RESERVE_MS));
    if (timeoutMs <= 0) {
      return AbortSignal.abort(new DOMException("Request deadline exceeded", "TimeoutError"));
    }
    return AbortSignal.timeout(timeoutMs);
  }
}
