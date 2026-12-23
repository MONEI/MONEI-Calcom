import type { Mode } from "../db/connections.ts";
import type { Deadline } from "../deadline.ts";
import { createMoneiClient } from "./client.ts";
import { MoneiAuthError } from "./errors.ts";

/** The mode of an account key that a merchant pastes; undefined for any other text. */
export function readPastedKeyMode(key: string): Mode | undefined {
  if (key.startsWith("pk_test_")) return "test";
  if (key.startsWith("pk_live_")) return "live";
  return undefined;
}

/**
 * The account of a MONEI key, or the refusal to show, also when the key is not of `mode`. A MONEI
 * failure other than a refused key is thrown, so the caller does not read an outage as a wrong key.
 */
export async function verifyMoneiKey(
  key: string,
  mode: Mode,
  deadline: Deadline,
): Promise<{ accountId: string } | { error: string }> {
  let allowed;
  try {
    allowed = await createMoneiClient(key, deadline).getAllowed();
  } catch (error) {
    if (error instanceof MoneiAuthError) return { error: "MONEI refused the API key." };
    throw error;
  }
  if (allowed.livemode !== (mode === "live")) {
    return { error: "The MONEI account mode does not match the API key." };
  }
  return { accountId: allowed.accountId };
}
