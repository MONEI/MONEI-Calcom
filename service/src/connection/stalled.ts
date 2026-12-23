import type { Connection } from "../db/connections.ts";
import type { AppContext } from "../handlers/context.ts";
import { computeDayStart, raiseAlert } from "./alerts.ts";

// Twelve scans in a row: longer than an outage that ends by itself.
const SCAN_ALERT_MS = 3 * 60 * 60_000;

/**
 * Reports a connection that cannot do its work, whatever its rows say: Cal.com needs a new sign-in, or no
 * scan for lost bookings was complete for hours. Once a day while the merchant is connected, and once
 * after a disconnect. `listed` can be old, and only saves reads.
 */
export async function reportStalledConnection(
  { connections, eventTypes }: Pick<AppContext, "connections" | "eventTypes">,
  listed: Connection,
) {
  if (listed.status === "active" && (listed.disconnectedAt !== undefined || isScanned(listed.lastScanAt))) return;
  const { connectionId } = listed;
  const connection = await connections.get(connectionId);
  if (!connection || connection.purgingAt !== undefined) return;
  const { status, disconnectedAt, lastScanAt = 0, alerts } = connection;
  const today = computeDayStart();

  if (status === "needs_reconnect") {
    const repeatAfter = disconnectedAt ?? today;
    if ((alerts?.needs_reconnect ?? 0) >= repeatAfter) return;
    const { hasOpenRows } = (await connections.readOpenRows(connectionId)) ?? {};
    if (hasOpenRows || (await eventTypes.listEnabled(connectionId)).length > 0) {
      await raiseAlert(connections, { connectionId, kind: "needs_reconnect", repeatAfter });
    }
    return;
  }
  if (disconnectedAt !== undefined) return;
  const enabled = await eventTypes.listEnabled(connectionId);
  // Before the first type was on there was nothing to scan.
  const scannedAt = Math.max(lastScanAt, Math.min(...enabled.map(({ enabledAt }) => enabledAt)));
  if (enabled.length > 0 && !isScanned(scannedAt)) {
    await raiseAlert(connections, { connectionId, kind: "scan_overdue", repeatAfter: today });
  }
}

function isScanned(scannedAt = 0) {
  return Date.now() - scannedAt <= SCAN_ALERT_MS;
}
