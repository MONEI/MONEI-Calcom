import { randomUUID } from "node:crypto";
import { GetCommand, QueryCommand } from "@aws-sdk/lib-dynamodb";
import { afterEach, beforeEach, type MockInstance, vi } from "vitest";
import type { Mode } from "../../src/db/connections.ts";
import type { EventTypeFields } from "../../src/db/eventTypes.ts";
import { Deadline } from "../../src/deadline.ts";
import { runSweep } from "../../src/handlers/sweep.ts";
import { useApiServer } from "./apiServer.ts";
import { mockCalcomBookings } from "./calcomBookings.ts";
import { clearTable } from "./localTable.ts";
import { mockMonei } from "./moneiServer.ts";

export const minute = 60_000;
export const hour = 60 * minute;
/** 2027-02-01 09:00 UTC: when each test begins. The seeded bookings start on 2027-03-01 10:00 UTC. */
const testStart = Date.UTC(2027, 1, 1, 9);
const eventTypeId = 101;

const eventTypeFields: EventTypeFields = {
  title: "Consultation",
  amount: 5000,
  currency: "EUR",
  paymentMethods: ["card", "bizum"],
  refundHoursBefore: 24,
  enabledAt: testStart - 24 * hour,
  original: { confirmationPolicy: { disabled: true } },
  status: "ok",
  attempts: 0,
};

/**
 * Cal.com, MONEI and a clock around the connector, for tests that take a booking through its life. Only
 * `Date` is faked: the timers of the calls run on.
 */
export function useBookings() {
  const server = useApiServer();
  const { ctx, table, connections, patchConnection, seedSignIn } = server;
  const { bookingPayments, bookings, payments, eventTypes, secrets } = ctx;
  const state = {} as {
    calcom: ReturnType<typeof mockCalcomBookings>;
    monei: ReturnType<typeof mockMonei>;
    errors: MockInstance<typeof console.error>;
  };

  beforeEach(async () => {
    await clearTable(table);
    vi.useFakeTimers({ toFake: ["Date"], now: testStart });
    state.calcom = mockCalcomBookings();
    state.monei = mockMonei();
    state.errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
  });
  afterEach(() => vi.useRealTimers());

  /** A merchant whose event type 101 costs 50 EUR, with a refund until 24 h before the start. */
  async function seedMerchant({ mode = "test", ...changes }: { mode?: Mode } & Partial<EventTypeFields> = {}) {
    const { connectionId, calcomUserId } = await seedSignIn();
    const moneiKey = `pk_${mode}_${randomUUID()}`;
    const moneiAccountId = `acct-${randomUUID()}`;
    state.monei.addAccount(moneiKey, { accountId: moneiAccountId, livemode: mode === "live" });
    await patchConnection(connectionId, { moneiKey: await secrets.encrypt(moneiKey), moneiAccountId, mode });
    await setEventType(changes);

    /** Its drift check is out of the way: these tests have no event type in Cal.com. */
    async function setEventType(fields: Partial<EventTypeFields>, id = eventTypeId) {
      const previous = await eventTypes.get(connectionId, id);
      const row = { ...eventTypeFields, ...fields };
      await eventTypes.save({ connectionId, eventTypeId: id }, previous, row, { workAt: testStart + 9_000 * hour });
    }
    function add(uid: string, fields: Record<string, unknown> = {}) {
      return state.calcom.add(uid, { hostId: calcomUserId, eventTypeId, ...fields });
    }
    function sendWebhook(uid: string, { isCancel = false, budgetMs = 25_000 } = {}) {
      return bookingPayments.onBookingChanged(connectionId, uid, { isCancel }, new Deadline(budgetMs));
    }

    function sendCallback(paymentId: string) {
      return bookingPayments.onMoneiResult(connectionId, paymentId, new Deadline(25_000));
    }

    return {
      connectionId,
      calcomUserId,
      moneiAccountId,
      setEventType,
      add,
      sendWebhook,
      /** Adds a booking and delivers its webhook, so the booker has the link of payment `pay-<n>`. */
      async request(uid: string, fields?: Record<string, unknown>) {
        add(uid, fields);
        await sendWebhook(uid);
      },
      /** The booker pays, and MONEI calls back. */
      async pay(paymentId: string) {
        state.monei.change(paymentId, { status: "SUCCEEDED" });
        return sendCallback(paymentId);
      },
      sendCallback,
      visitReturn: (uid: string) => bookingPayments.onReturn(connectionId, uid, new Deadline(25_000)),
      visitRetry: (uid: string) => bookingPayments.onRetry(connectionId, uid, new Deadline(25_000)),
      getBooking: (uid: string) => bookings.get(connectionId, uid),
      getPayment: (paymentId: string) => payments.get(connectionId, paymentId),
      getConnection: () => connections.get(connectionId),
      /** Runs `work` while another worker has the chain of `uid`. */
      async holdChain<T>(uid: string, work: () => Promise<T>) {
        const outcome = await ctx.locks.runWithLock(connectionId, `chain#${uid}`, work);
        if (outcome === "held") throw new Error("The chain is locked already");
        return outcome.value;
      },
    };
  }

  /** Moves the clock and runs the scheduled sweep. */
  async function sweepAfter(ms: number) {
    vi.setSystemTime(Date.now() + ms);
    await runSweep(ctx);
  }

  /** Runs `work` in a Lambda that stops right after the write that makes `isStored` true: nothing follows it. */
  async function stopAfterWrite(work: () => Promise<unknown>, isStored: () => Promise<boolean>) {
    const client = table.getDocumentClient();
    const send = client.send.bind(client) as (command: unknown) => Promise<unknown>;
    const stopped = Promise.withResolvers<void>();
    const spy = vi.spyOn(client, "send").mockImplementation((async (command: unknown) => {
      const result = await send(command);
      const isRead = command instanceof GetCommand || command instanceof QueryCommand;
      if (isRead || !(await isStored())) return result;
      stopped.resolve();
      return new Promise(() => undefined);
    }) as typeof client.send);
    const finished = work().then(() => {
      throw new Error("The work ended without the write");
    });
    await Promise.race([stopped.promise, finished]);
    spy.mockRestore();
  }

  function listLogs(level: "warning" | "critical") {
    return state.errors.mock.calls
      .map(([line]) => JSON.parse(String(line)) as { level: string; event: string })
      .filter((entry) => entry.level === level)
      .map(({ event }) => event);
  }

  return {
    ...server,
    get calcom() {
      return state.calcom;
    },
    get monei() {
      return state.monei;
    },
    seedMerchant,
    sweepAfter,
    stopAfterWrite,
    listLogs,
  };
}
