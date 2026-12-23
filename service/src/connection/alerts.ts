import type { Connections } from "../db/connections.ts";
import { log } from "../log.ts";

/** The start of the UTC day, for an alert that is raised once a day. */
export function computeDayStart() {
  return new Date().setUTCHours(0, 0, 0, 0);
}

/**
 * Raises an alert about a connection: again only when the last one is older than `repeatAfter`, and without
 * it once for good. Two workers at the same moment can both raise it.
 */
export async function raiseAlert(
  connections: Pick<Connections, "get" | "saveAlert">,
  { connectionId, kind, repeatAfter }: { connectionId: string; kind: string; repeatAfter?: number },
) {
  const connection = await connections.get(connectionId);
  const lastAt = connection?.alerts?.[kind];
  if (!connection || (lastAt !== undefined && (repeatAfter === undefined || lastAt >= repeatAfter))) return;
  // Logged first, as every alarm: a Lambda that stops after the save would leave it out for good.
  log("critical", kind, { connectionId });
  await connections.saveAlert(connectionId, kind);
}
