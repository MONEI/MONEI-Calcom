import { type Connection, MAX_RETENTION_MS, RETENTION_MS } from "../db/connections.ts";
import type { AppContext } from "../handlers/context.ts";
import { raiseAlert } from "./alerts.ts";

/**
 * Deletes a connection that was disconnected long enough ago and owes nothing any more, with all its
 * rows. While a booking or a refund still needs it, it stays with its keys, and that is reported once.
 */
export async function purgeConnection(
  { connections, eventTypes }: Pick<AppContext, "connections" | "eventTypes">,
  { connectionId, disconnectedAt }: Pick<Connection, "connectionId" | "disconnectedAt">,
) {
  if (disconnectedAt === undefined || Date.now() - disconnectedAt < RETENTION_MS) return;
  const current = await connections.readOpenRows(connectionId);
  if (!current) return;
  const { connection, hasOpenRows } = current;
  if (connection.purgingAt === undefined) {
    // A sign-in since the caller's read connected it again, or a new disconnect started the time again.
    if (connection.disconnectedAt !== disconnectedAt) return;
    // Cal.com still holds each booking of an enabled type, and after the purge nobody could answer them.
    const hasWork = hasOpenRows || (await eventTypes.listEnabled(connectionId)).length > 0;
    if (hasWork) {
      const isOverdue = Date.now() - disconnectedAt >= MAX_RETENTION_MS;
      if (isOverdue) await raiseAlert(connections, { connectionId, kind: "purge_overdue" });
      return;
    }
    const started = await connections.startPurge({ connectionId, disconnectedAt, keySeq: connection.keySeq });
    if (started === "unchanged") return;
  }
  await connections.finishPurge(connection);
}
