import type { CalcomClient } from "../calcom/client.ts";
import { CalcomError, isCalcomNotFound, isCalcomRefusal } from "../calcom/errors.ts";
import type { CalcomBooking } from "../calcom/schemas.ts";
import type { createCalcomAccess } from "../calcom/tokens.ts";
import type { BookingFields, createBookings } from "../db/bookings.ts";
import { type Connection, type Connections, rowPrefixes } from "../db/connections.ts";
import { type createEventTypes, type EventTypeRow, isEnabled } from "../db/eventTypes.ts";
import type { Deadline } from "../deadline.ts";
import type { Env } from "../env.ts";
import { logFailure } from "../failures.ts";
import { log } from "../log.ts";
import { isGone } from "../missing.ts";
import { canMoveOn, computeTerms, coversBooking, isWaiting } from "./decide.ts";

const MINUTE_MS = 60_000;

const SCAN_EVERY_MS = 15 * MINUTE_MS;
// Cal.com can show a booking later than it dates it.
const SCAN_OVERLAP_MS = 60 * MINUTE_MS;

// A booking that was rescheduled more often while no webhook reached us starts a chain of its own.
const MAX_WALK_STEPS = 10;

/**
 * Finds the bookings of ours that have no row yet, and gives each one its work: a row that starts a chain,
 * or the row of the earlier booking that it was rescheduled from. It takes no lock and reads no payment.
 */
export function createClaims({
  env,
  connections,
  bookings,
  eventTypes,
  openCalcomFor,
}: {
  env: Env;
  connections: Connections;
  bookings: ReturnType<typeof createBookings>;
  eventTypes: ReturnType<typeof createEventTypes>;
  openCalcomFor: ReturnType<typeof createCalcomAccess>["openCalcomFor"];
}) {
  /** The event type of a booking, when it takes payments. */
  async function findEnabledType({ connectionId }: Connection, { eventTypeId }: CalcomBooking) {
    const eventType = eventTypeId === undefined ? undefined : await eventTypes.get(connectionId, eventTypeId);
    return eventType && isEnabled(eventType) ? eventType : undefined;
  }

  /**
   * Rows 1 and 2: the first row of a booking that waits for a payment through us, with the terms of now.
   * Undefined when the booking is not ours.
   */
  function buildFields(
    // A type that a held lock kept from the disconnect stays on for a while.
    { calcomUserId, disconnectedAt = Infinity }: Connection,
    booking: CalcomBooking,
    eventType: EventTypeRow | undefined,
  ): BookingFields | undefined {
    const { uid, start, createdAt, hostIds } = booking;
    if (!eventType || !isWaiting(booking) || !hostIds.includes(calcomUserId)) return undefined;
    if (createdAt < eventType.enabledAt || createdAt > disconnectedAt) return undefined;
    const { eventTypeId, title, amount, currency, paymentMethods, refundHoursBefore } = eventType;
    // From our first sight: a booking that we find late still gets the full time.
    const deadlineAt = Date.now() + env.DEADLINE_MINUTES * MINUTE_MS;
    return {
      chainId: uid,
      eventTypeId,
      title,
      amount,
      currency,
      paymentMethods,
      refundHoursBefore,
      ...computeTerms({ deadlineAt, refundHoursBefore }, start),
    };
  }

  /**
   * Walks a rescheduled booking back to the nearest earlier one that has a row. `next`: the booking
   * that came right after that one. "lost": one of them is gone or Cal.com refuses to show it, or there are
   * too many, so an earlier one can still have a row.
   */
  async function findEarlierRow(connectionId: string, booking: CalcomBooking, calcom: CalcomClient) {
    let next = booking;
    let earlierUid = booking.rescheduledFromUid;
    for (let step = 1; earlierUid !== undefined; step += 1) {
      if (step > MAX_WALK_STEPS) {
        log("warning", "reschedule_walk_stopped", { connectionId, uid: booking.uid });
        return "lost";
      }
      const row = await bookings.get(connectionId, earlierUid);
      // The chain of a booking that is gone moves no more.
      if (row) return isGone(row.missing?.[earlierUid] ?? Infinity) ? "lost" : { row, next };
      let earlier: CalcomBooking;
      try {
        earlier = await calcom.getBooking(earlierUid);
      } catch (error) {
        // No row keeps the time of the first 404, so it counts from the booking that we look for.
        if (!isCalcomRefusal(error) || (isCalcomNotFound(error) && !isGone(booking.createdAt))) throw error;
        return "lost";
      }
      next = earlier;
      earlierUid = earlier.rescheduledFromUid;
    }
    return undefined;
  }

  /**
   * Finds the work of a booking without a row. A rescheduled one belongs to the chain of the booking
   * before it, which is made due and moves under its own lock. Else it starts a chain (rows 1 and 2), also
   * when the payment before it does not cover it: then the earlier row is due as well, and ends.
   * `dueUid`: the row that is due now. `isLeft`: the booking is of one of our chains and has no row yet, so
   * the caller must look at it again. Neither for a booking that has a row or is not ours.
   *
   * `eventType`: the row to take the terms from. Without it, the one that takes payments at the moment
   * when the row is made: the merchant can change the price during a long list or walk.
   */
  async function claimBooking(
    connection: Connection,
    booking: CalcomBooking,
    { eventType, calcom }: { eventType?: EventTypeRow; calcom: CalcomClient },
  ): Promise<{ dueUid?: string; isLeft?: true }> {
    const { connectionId } = connection;
    const { uid } = booking;
    if (await bookings.get(connectionId, uid)) return {};

    const found = await findEarlierRow(connectionId, booking, calcom);
    if (found && found !== "lost") {
      const { row, next } = found;
      if (canMoveOn(row)) {
        const marked = await bookings.markDue(connectionId, row.uid);
        // Never a new chain here, also when the row changed since: the booker would pay twice.
        // The chain can also move to another booking that came after this one.
        if (coversBooking(row, next, connection)) return { dueUid: marked === "written" ? row.uid : undefined, isLeft: true };
      }
      // Another worker moves the chain along at this moment.
      if (row.state === "moved" && row.movedTo === next.uid) return { isLeft: true };
    }

    const fields = buildFields(connection, booking, eventType ?? (await findEnabledType(connection, booking)));
    if (!fields) return {};
    if (found === "lost" && (await hasPaidBooking(connectionId, fields.eventTypeId))) {
      log("critical", "booker_may_pay_twice", { connectionId, uid });
    }
    const written = await bookings.create(connectionId, uid, fields);
    return written === "written" ? { dueUid: uid } : {};
  }

  /** Whether a paid booking of the event type can be the one that a lost walk was looking for. */
  async function hasPaidBooking(connectionId: string, eventTypeId: number) {
    const rows = await bookings.list(connectionId);
    return rows.some(
      ({ state, movedTo, ...row }) =>
        row.eventTypeId === eventTypeId &&
        movedTo === undefined &&
        (state === "paid" || state === "confirmed" || state === "cancelled_kept"),
    );
  }

  return {
    /** The first row of a booking as `buildFields` gives it, by the event type as it is now. */
    async findFields(connection: Connection, booking: CalcomBooking) {
      return buildFields(connection, booking, await findEnabledType(connection, booking));
    },

    /** Claims one booking, by its event type as it is now: see `claimBooking`. */
    async claim(connection: Connection, booking: CalcomBooking, calcom: CalcomClient) {
      return claimBooking(connection, booking, { calcom });
    },

    /**
     * Finds the waiting bookings whose webhook got lost, when the last look is old enough. Returns the
     * keys of the rows that are due now for them. A look counts as done only when it read every booking and
     * left none of ours without a row.
     */
    async scan(connectionId: string, deadline: Deadline): Promise<string[]> {
      const now = Date.now();
      const connection = await connections.get(connectionId);
      if (!connection || connection.purgingAt !== undefined) return [];
      const { lastScanAt = 0, disconnectedAt, status } = connection;
      if (disconnectedAt !== undefined || status === "needs_reconnect" || now - lastScanAt <= SCAN_EVERY_MS) return [];
      const enabled = await eventTypes.listEnabled(connectionId);
      if (enabled.length === 0) return [];

      const calcom = await openCalcomFor(connection, deadline);
      const waiting = calcom.listUnconfirmedBookings({
        eventTypeIds: enabled.map(({ eventTypeId }) => eventTypeId),
        afterCreatedAt: Math.max(lastScanAt - SCAN_OVERLAP_MS, Math.min(...enabled.map(({ enabledAt }) => enabledAt))),
      });
      const claimed: string[] = [];
      let isDone = true;
      for await (const booking of waiting) {
        if (!booking) {
          isDone = false;
          continue;
        }
        // The merchant can have disconnected since the start. The next scan or the restore finds it when it is ours.
        if (booking.createdAt > now) continue;
        try {
          const { dueUid, isLeft } = await claimBooking(connection, booking, { calcom });
          if (dueUid !== undefined) claimed.push(`${rowPrefixes.booking}${dueUid}`);
          if (isLeft) isDone = false;
        } catch (error) {
          // It must not keep the bookings after it from their link.
          isDone = false;
          logFailure("scan_booking_failed", { connectionId, uid: booking.uid }, error);
        }
      }
      if (isDone) await connections.saveScan(connectionId, now);
      return claimed;
    },

    /**
     * Creates the missing rows of an event type whose time with us ends: every booking since it was
     * enabled that still waits for us, up to its `releasedAt`.
     */
    async claimWaiting(
      { connection, eventType }: { connection: Connection; eventType: EventTypeRow },
      calcom: CalcomClient,
    ) {
      const { eventTypeId, enabledAt, releasedAt = enabledAt } = eventType;
      const waiting = calcom.listUnconfirmedBookings({ eventTypeIds: [eventTypeId], afterCreatedAt: enabledAt });
      let isDone = true;
      for await (const booking of waiting) {
        if (booking && booking.createdAt > releasedAt) continue;
        const { isLeft } = booking ? await claimBooking(connection, booking, { eventType, calcom }) : { isLeft: true };
        if (isLeft) isDone = false;
      }
      // The event type stays with us until every booking of ours has a row.
      if (!isDone) throw new CalcomError({ kind: "retryable" });
    },
  };
}

export type Claims = ReturnType<typeof createClaims>;
