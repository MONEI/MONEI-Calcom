import type { Connection, Connections } from "../db/connections.ts";
import type { createLocks } from "../db/locks.ts";

/**
 * Runs work on a connection under its lock `key`, with the connection as it is now: the caller's copy can
 * be minutes old, and a sign-in, a disconnect or a purge can come between. "held": another worker has the
 * lock. "gone": the connection is deleted or being purged, and its rows go with it.
 */
export async function runOnConnection<T>(
  { connections, locks }: { connections: Connections; locks: ReturnType<typeof createLocks> },
  { connectionId, key }: { connectionId: string; key: string },
  run: (connection: Connection) => Promise<T>,
): Promise<"held" | "gone" | { value: T }> {
  const outcome = await locks.runWithLock(connectionId, key, async () => {
    const connection = await connections.get(connectionId);
    if (!connection || connection.purgingAt !== undefined) return "gone" as const;
    return { value: await run(connection) };
  });
  return outcome === "held" ? outcome : outcome.value;
}
