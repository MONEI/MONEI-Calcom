import { purgeConnection } from "../connection/purge.ts";
import { reportStalledConnection } from "../connection/stalled.ts";
import { type Connection, rowPrefixes } from "../db/connections.ts";
import { Deadline } from "../deadline.ts";
import { logFailure } from "../failures.ts";
import { log } from "../log.ts";
import { type AppContext, createRequestDeadline } from "./context.ts";

// Of each index, before the scan: one kind of work never takes the whole time of a connection.
const ROWS_PER_CONNECTION = 20;
// A step that starts in the last moment has 25 s more, and all must end before the Lambda timeout of
// 240 s, which stops the run without a log.
const RUN_BUDGET_MS = 200_000;
const CONNECTION_BUDGET_MS = 60_000;
const PARALLEL_CONNECTIONS = 10;

/** Every 5 minutes. Some connections run in parallel and one connection's failure never stops the others. */
export async function runSweep(ctx: AppContext) {
  const run = new Deadline(RUN_BUDGET_MS);
  const connections = await listConnections(ctx);
  // In a new order each time: a run that ends early must not leave out the same ones again.
  const waiting = connections
    .map((connection) => ({ connection, order: Math.random() }))
    .toSorted((a, b) => a.order - b.order)
    .map(({ connection }) => connection);
  await Promise.all(Array.from({ length: PARALLEL_CONNECTIONS }, sweepWaiting));

  async function sweepWaiting() {
    for (let connection = waiting.shift(); connection; connection = waiting.shift()) {
      try {
        await sweepConnection(ctx, connection, new Deadline(Math.min(CONNECTION_BUDGET_MS, run.remainingMs)));
      } catch (error) {
        log("critical", "sweep_connection_failed", { connectionId: connection.connectionId }, error);
      }
    }
  }
}

async function listConnections(ctx: AppContext) {
  try {
    return await ctx.connections.list();
  } catch (error) {
    // The alarm reads the log: a run that only rejects would stop every connection in silence.
    log("critical", "sweep_failed", {}, error);
    throw error;
  }
}

/**
 * The urgent rows first, then the slow re-reads, the lost bookings, and the re-reads that are left. The
 * purge comes last, and only when nothing was cut off.
 */
async function sweepConnection(ctx: AppContext, connection: Connection, budget: Deadline) {
  const { connectionId } = connection;
  const { listDue, listChecks } = ctx.workLists;
  const now = Date.now();
  // The index can still show a row that was just worked on, and one with a held lock stays in it.
  const seen = new Set<string>();
  const readChecks = () => listChecks(connectionId, now, ROWS_PER_CONNECTION);

  await sweepRows(() => listDue(connectionId, now, ROWS_PER_CONNECTION));
  await sweepRows(readChecks);
  await sweepRows(() => scanBookings(ctx, connectionId));
  while ((await sweepRows(readChecks)) > 0);

  await reportStalledConnection(ctx, connection);
  if (budget.remainingMs > 0) await purgeConnection(ctx, connection);

  /** Returns how many new rows it worked on. 0 also when the time is over: then nothing more can start. */
  async function sweepRows(list: () => Promise<string[]>) {
    if (budget.remainingMs === 0) return 0;
    const rowKeys = (await list()).filter((rowKey) => !seen.has(rowKey));
    for (const rowKey of rowKeys) {
      if (budget.remainingMs === 0) return 0;
      seen.add(rowKey);
      await sweepRow(ctx, connectionId, rowKey);
    }
    return rowKeys.length;
  }
}

async function scanBookings(ctx: AppContext, connectionId: string) {
  try {
    return await ctx.claims.scan(connectionId, createRequestDeadline());
  } catch (error) {
    logFailure("sweep_scan_failed", { connectionId }, error);
    return [];
  }
}

async function sweepRow(ctx: AppContext, connectionId: string, rowKey: string) {
  const deadline = createRequestDeadline();
  const id = rowKey.slice(rowKey.indexOf("#") + 1);
  try {
    if (rowKey.startsWith(rowPrefixes.booking)) await ctx.bookingPayments.runBooking(connectionId, id, deadline);
    else if (rowKey.startsWith(rowPrefixes.payment)) await ctx.bookingPayments.runPayment(connectionId, id, deadline);
    else if (rowKey.startsWith(rowPrefixes.eventType)) {
      await ctx.eventTypeSetup.sweep({ connectionId, eventTypeId: Number(id) }, deadline);
    } else throw new Error("No worker for this kind of row");
  } catch (error) {
    logFailure("sweep_row_failed", { connectionId, rowKey }, error);
  }
}
