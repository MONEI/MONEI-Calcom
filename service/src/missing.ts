import { isCalcomNotFound } from "./calcom/errors.ts";
import { readMoneiHttpStatus } from "./monei/errors.ts";

const GONE_AFTER_MS = 60 * 60_000;

/** Whether Cal.com or MONEI answered that it has no such thing (404). */
export function isNotFound(error: unknown) {
  return isCalcomNotFound(error) || readMoneiHttpStatus(error) === 404;
}

/** Whether a thing that is missing since then does not come back. */
export function isGone(missingSince: number) {
  return Date.now() - missingSince >= GONE_AFTER_MS;
}

/**
 * Reads a thing that exists as far as we know: a booking, a payment or an event type, by its `id`. A 404 is
 * thrown like every failed read, and the row keeps the time of the first one. Undefined: the thing is gone,
 * as an hour passed with no read that found it. The caller must store `row`, also after a failure.
 */
export async function readKnown<T>(
  row: { missing?: Record<string, number> },
  id: string,
  read: () => Promise<T>,
): Promise<T | undefined> {
  const { [id]: missingSince = Date.now(), ...others } = row.missing ?? {};
  try {
    const found = await read();
    row.missing = Object.keys(others).length > 0 ? others : undefined;
    return found;
  } catch (error) {
    if (!isNotFound(error)) throw error;
    row.missing = { ...others, [id]: missingSince };
    if (!isGone(missingSince)) throw error;
    return undefined;
  }
}
