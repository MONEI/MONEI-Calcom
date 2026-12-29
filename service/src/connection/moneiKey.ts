import type { Mode } from "../db/connections.ts";
import type { Deadline } from "../deadline.ts";
import type { AppContext } from "../handlers/context.ts";
import { verifyMoneiKey } from "../monei/credentials.ts";
import { disconnectedRefusal, type Refusal } from "../refusal.ts";

/**
 * Checks a MONEI key of `mode` with MONEI and stores it, with its account, on the connection: a
 * pasted account key, or the scoped key of Connect with MONEI. Returns the refusal to show, or, when
 * the key is stored, whether it replaced an older one. A key of another account or mode is refused
 * while a booking, payment or event type still needs the stored one: that key could not read or
 * refund the payments of the first account. A MONEI outage is thrown.
 */
export async function attachMoneiKey(
  { connections, secrets }: Pick<AppContext, "connections" | "secrets">,
  { connectionId, moneiKey, mode }: { connectionId: string; moneiKey: string; mode: Mode },
  deadline: Deadline,
): Promise<{ refusal: Refusal } | { refusal?: undefined; hasOlderKey: boolean }> {
  const verified = await verifyMoneiKey(moneiKey, mode, deadline);
  if ("error" in verified) return { refusal: { status: 400, error: verified.error } };
  const { accountId } = verified;

  const current = await connections.readOpenRows(connectionId);
  if (!current || current.connection.disconnectedAt !== undefined) return { refusal: disconnectedRefusal };
  const { connection, hasOpenRows } = current;
  const isSameAccount = connection.moneiAccountId === accountId && connection.mode === mode;
  if (hasOpenRows && !isSameAccount) {
    return {
      refusal: {
        status: 409,
        error:
          "This MONEI API key belongs to another MONEI account or mode. Try again when no booking or refund is open and no event type is being changed.",
      },
    };
  }

  const written = await connections.setMoneiKey(connectionId, connection.keySeq, {
    moneiKey: await secrets.encrypt(moneiKey),
    moneiAccountId: accountId,
    mode,
  });
  if (written === "unchanged") {
    return { refusal: { status: 409, error: "The connection changed at the same moment. Try again." } };
  }
  return { hasOlderKey: written.hasOlderKey };
}
