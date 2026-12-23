import { $remove, $set, number, QueryCommand, record, string } from "dynamodb-toolbox";
import type { AppTable } from "./table.ts";

const RETRY_BASE_MS = 5 * 60_000;
const RETRY_MAX_MS = 60 * 60_000;
const STUCK_ALERT_MS = 60 * 60_000;

function getDuePartition(connectionId: string) {
  return `DUE#${connectionId}`;
}

function getCheckPartition(connectionId: string) {
  return `CHECK#${connectionId}`;
}

// Zero-padded, so the text order of the index is the time order.
function padTime(time: number) {
  return String(time).padStart(16, "0");
}

/**
 * The sparse `due` index keys of a row that has work at `time` (epoch ms). `rowKey` is the row's SK,
 * so two kinds of rows due at one time never share a sort key.
 */
export function buildDueKeys(connectionId: string, rowKey: string, time: number) {
  return { duePK: getDuePartition(connectionId), dueSK: `${padTime(time)}#${rowKey}` };
}

/** The sparse `check` index keys of a row that is only read again at `time`; see `buildDueKeys`. */
export function buildCheckKeys(connectionId: string, rowKey: string, time: number) {
  return { checkPK: getCheckPartition(connectionId), checkSK: `${padTime(time)}#${rowKey}` };
}

/** When a row is worked on next, epoch ms. None of the two: it has no work left. */
export type NextWork = { dueAt?: number; checkAt?: number };

/** Both index keys for an update of a row: the ones that `next` leaves out are removed. */
export function buildRowKeys(connectionId: string, rowKey: string, { dueAt, checkAt }: NextWork) {
  return {
    ...(dueAt === undefined ? { duePK: $remove(), dueSK: $remove() } : buildDueKeys(connectionId, rowKey, dueAt)),
    ...(checkAt === undefined
      ? { checkPK: $remove(), checkSK: $remove() }
      : buildCheckKeys(connectionId, rowKey, checkAt)),
  };
}

/** When to try a row again that could not advance, after `attempts` earlier tries: 5 minutes to 1 hour. */
export function computeRetryTime(attempts: number) {
  return Date.now() + Math.min(RETRY_BASE_MS * 2 ** attempts, RETRY_MAX_MS);
}

/** What every kind of row with work stores about the tries that did not advance it. */
export type Tries = {
  attempts: number;
  /** When the first of these tries failed. Absent on a row that advances. */
  failingSince?: number;
  /** When each kind of alert was logged. */
  alerts?: Record<string, number>;
  /** The time of the first 404 for each thing that is missing, by its id: see `readKnown`. */
  missing?: Record<string, number>;
};

/** What each kind of row with work has in its schema: its tries, and its keys in the two indexes. */
export const workAttributes = {
  attempts: number(),
  failingSince: number().optional(),
  alerts: record(string(), number()).optional(),
  missing: record(string(), number()).optional(),
  // Present only while the row has work.
  duePK: string().optional(),
  dueSK: string().optional(),
  checkPK: string().optional(),
  checkSK: string().optional(),
};

/** Every change that advances a row clears its tries. */
export const noTries = { attempts: 0, failingSince: undefined } satisfies Partial<Tries>;

/**
 * One more try that did not advance the row. With `alert`, `isAlertDue` tells the caller to log it: the
 * row is stuck for `afterMs` (1 hour), counted from its first failed try and not before `since`. Once
 * for each time that the row gets stuck.
 */
export function buildFailedTry(
  { attempts, failingSince = Date.now(), alerts }: Tries,
  alert?: { kind: string; since?: number; afterMs?: number },
) {
  const now = Date.now();
  const tried = { attempts: attempts + 1, failingSince };
  if (!alert) return { changes: tried, isAlertDue: false };
  const { kind, since = 0, afterMs = STUCK_ALERT_MS } = alert;
  const isStuck = now - Math.max(failingSince, since) >= afterMs;
  const isLogged = (alerts?.[kind] ?? 0) >= failingSince;
  if (!isStuck || isLogged) return { changes: tried, isAlertDue: false };
  return { changes: { ...tried, alerts: { ...alerts, [kind]: now } }, isAlertDue: true };
}

/** The changes of a row for an update: a field that is present and undefined is removed. */
export function buildRowChanges({
  alerts,
  missing,
  ...changes
}: Pick<Tries, "alerts" | "missing"> & { [field: string]: unknown }) {
  return {
    ...Object.fromEntries(Object.entries(changes).map(([name, value]) => [name, value ?? $remove()])),
    ...(alerts && { alerts: $set(alerts) }),
    // Every write says what is missing now: a time that a later read made void would end the row too early.
    missing: missing ? $set(missing) : $remove(),
  };
}

/** The rows of a connection that the sweep must work on, of every kind, as their SKs. */
export function createWorkLists(table: AppTable) {
  async function list(index: "due" | "check", partition: string, now: number, limit: number) {
    const { Items = [] } = await table
      .build(QueryCommand)
      .query({ index, partition, range: { lt: padTime(now + 1) } })
      .options({ limit })
      .send();
    return Items.map(({ SK }) => String(SK));
  }

  return {
    /** Urgent work, the oldest first. */
    listDue: (connectionId: string, now: number, limit: number) =>
      list("due", getDuePartition(connectionId), now, limit),
    /** Slow re-reads, the oldest first. */
    listChecks: (connectionId: string, now: number, limit: number) =>
      list("check", getCheckPartition(connectionId), now, limit),
  };
}
