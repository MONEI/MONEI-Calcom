import { createBookingPayments } from "../bookings/bookingPayments.ts";
import { createClaims } from "../bookings/claims.ts";
import { createCalcomAccess } from "../calcom/tokens.ts";
import { createSecrets } from "../crypto/secrets.ts";
import { createBookings } from "../db/bookings.ts";
import { createConnections } from "../db/connections.ts";
import { createConnectStates } from "../db/connectStates.ts";
import { createWorkLists } from "../db/due.ts";
import { createEventTypes } from "../db/eventTypes.ts";
import { createLocks } from "../db/locks.ts";
import { createMailLimits } from "../db/mailLimits.ts";
import { createPayments } from "../db/payments.ts";
import type { AppTable } from "../db/table.ts";
import { Deadline } from "../deadline.ts";
import type { Env } from "../env.ts";
import { createEventTypeSetup } from "../eventTypes/eventTypes.ts";
import { createMoneiClient } from "../monei/client.ts";
import { createSessions } from "../session.ts";

export function createAppContext(env: Env, table: AppTable) {
  const secrets = createSecrets(env);
  const connections = createConnections(table);
  const locks = createLocks(table);
  const calcomAccess = createCalcomAccess({ env, secrets, connections, locks });
  const eventTypes = createEventTypes(table, connections);
  const bookings = createBookings(table, connections);
  const payments = createPayments(table, connections);
  /** With the connection's stored (encrypted) MONEI key. */
  const openMoneiFor = async ({ moneiKey }: { moneiKey: string }, deadline: Deadline) =>
    createMoneiClient(await secrets.decrypt(moneiKey), deadline);
  const claims = createClaims({ env, connections, bookings, eventTypes, ...calcomAccess });
  const bookingPayments = createBookingPayments({
    env,
    connections,
    locks,
    bookings,
    payments,
    claims,
    mailLimits: createMailLimits(table),
    openMoneiFor,
    ...calcomAccess,
  });
  return {
    env,
    secrets,
    connections,
    connectStates: createConnectStates(table),
    locks,
    bookings,
    payments,
    claims,
    bookingPayments,
    sessions: createSessions(secrets),
    ...calcomAccess,
    eventTypes,
    eventTypeSetup: createEventTypeSetup({
      env,
      secrets,
      connections,
      locks,
      eventTypes,
      claims,
      ...calcomAccess,
    }),
    workLists: createWorkLists(table),
    openMoneiFor,
  };
}

export type AppContext = ReturnType<typeof createAppContext>;

// HTTP API stops a request at 30 s; a request can make several Cal.com and MONEI calls.
const REQUEST_BUDGET_MS = 25_000;

export function createRequestDeadline() {
  return new Deadline(REQUEST_BUDGET_MS);
}
