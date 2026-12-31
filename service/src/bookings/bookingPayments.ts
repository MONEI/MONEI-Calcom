import { setTimeout as sleep } from "node:timers/promises";
import type { Payment } from "@monei-js/node-sdk";
import type { CalcomClient } from "../calcom/client.ts";
import { CalcomError, isCalcomRefusal } from "../calcom/errors.ts";
import type { CalcomBooking } from "../calcom/schemas.ts";
import type { createCalcomAccess } from "../calcom/tokens.ts";
import { computeDayStart, raiseAlert } from "../connection/alerts.ts";
import { runOnConnection } from "../connection/lockedRun.ts";
import { type BookingChanges, type BookingRow, computePaymentChanges, type createBookings } from "../db/bookings.ts";
import type { Connection, Connections, Mode, RowWrite } from "../db/connections.ts";
import { buildFailedTry, computeRetryTime, type NextWork, noTries } from "../db/due.ts";
import type { createLocks } from "../db/locks.ts";
import type { createMailLimits } from "../db/mailLimits.ts";
import { type createPayments, LAST_READ_MS, type PaymentChanges, type PaymentRow } from "../db/payments.ts";
import type { Deadline } from "../deadline.ts";
import type { Env } from "../env.ts";
import { isUpstreamFailure, logFailure } from "../failures.ts";
import { pickCalcomLanguage } from "../language.ts";
import { log } from "../log.ts";
import { isGone, isNotFound, readKnown } from "../missing.ts";
import type { MoneiClient } from "../monei/client.ts";
import { describeMoneiRefusal, isMoneiRefusal, MoneiAuthError } from "../monei/errors.ts";
import type { Claims } from "./claims.ts";
import {
  canMoveOn,
  computeCancelTime,
  computeNextCheck,
  computeTerms,
  coversBooking,
  findUnseenCancel,
  getPayUrl,
  isCancelled,
  isConfirmOwed,
  isInRefundTime,
  isWaiting,
  mayOweRefund,
  readPaymentState,
} from "./decide.ts";
import { buildDescription, getDeclineReason } from "./messages.ts";
import { isAwaited, isAwaitingPayment } from "./states.ts";

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
/**
 * A link that is not sent by then is late. A first try that fails is repeated by the second sweep at the
 * latest, so a link that only needed that is out before.
 */
export const NO_LINK_ALERT_MS = 15 * MINUTE_MS;

// Time for the merchant to sign in again: a read after the start can still find a cancel to refund.
const UNREAD_END_MS = 7 * 24 * HOUR_MS;

// Each "Try again" makes one more, and anyone with the link of the booking can ask for it.
const MAX_CHAIN_PAYMENTS = 10;

// MONEI also refuses a refund while another one of the same payment runs.
const MAX_REFUND_REFUSALS = 3;
// With the waits between the tries, more than an hour: a short failure at MONEI ends no last read.
const MAX_KEY_REFUSALS = 5;

// A booker waits for the answer, so a held lock is tried again before they see "processing".
const VISIT_LOCK_TRIES = 3;
const VISIT_LOCK_WAIT_MS = 500;

/** What a booker sees after a pay visit. `url`: the Cal.com booking, or the MONEI page to pay on. */
export type PayPage =
  | { page: "booking" | "pay"; url: string }
  /**
   * - `closed`: the booking ended, its time to pay is over, or it had too many payments.
   * - `processing`: the payment or another worker is not ready; the same visit works later.
   * - `retry`: the last payment ended unpaid and the booker can make a new one.
   * - `paused`: the merchant must connect again before a new payment is possible.
   * - `unavailable`: Cal.com or MONEI did not do their part now.
   * - `unknown`: the connection has no such booking.
   */
  | { page: "closed" | "processing" | "retry" | "paused" | "unavailable" | "unknown" };

type PayingConnection = Connection & { moneiKey: string; moneiAccountId: string; mode: Mode };

/** What one locked run works with. `connection` was read under the lock. */
type Tools = { connection: PayingConnection; monei: MoneiClient; openCalcom: () => Promise<CalcomClient> };

/**
 * One locked run on a booking. `row` is always the stored one: `save` replaces it. `payment` is its
 * current payment and `booking` the Cal.com booking (undefined: it is gone), as last read. `next` is read with
 * it: the booking that it was rescheduled to, when the chain can still go there (undefined: also when gone).
 */
type Run = Tools & { row: BookingRow; payment?: Payment; booking?: CalcomBooking; next?: CalcomBooking };

/** Another worker or a mark changed a row since this run read it: the row is due, and the next run reads it again. */
class RowChangedError extends Error {
  override name = "RowChangedError";
}

function hasWork({ duePK, checkPK }: Pick<BookingRow, "duePK" | "checkPK">) {
  return duePK !== undefined || checkPK !== undefined;
}

/**
 * Whether a booking that we cannot read is over for so long that its row ends. The hour after a 404 comes
 * first, also when it is about the booking that came after it: see `readKnown`.
 */
function isLongOver({ start, missing = {} }: BookingRow) {
  return Object.values(missing).every((since) => isGone(since)) && Date.now() - start >= UNREAD_END_MS;
}

/** Whether the payment was made with the MONEI account and mode that the connection has now. */
function isOfAccount(
  { moneiAccountId, mode }: PaymentRow,
  connection: Pick<PayingConnection, "moneiAccountId" | "mode">,
) {
  return moneiAccountId === connection.moneiAccountId && mode === connection.mode;
}

function isPaidBack({ status, amount, refundedAmount = 0 }: Payment) {
  return status === "REFUNDED" || refundedAmount >= amount;
}

/**
 * Takes a booking from the request to the payment, the confirmation, and the refund of a cancel. Each
 * method reads the booking and its payment again under the lock of the chain, so a repeated, a late or
 * a false call does no harm. A Cal.com or MONEI failure is logged and the row is tried again by the
 * sweep. Thrown, so that the sender repeats it: a mark that could not be stored, and a Cal.com failure,
 * also a 404, on a booking that has no row yet.
 */
export function createBookingPayments({
  env,
  connections,
  locks,
  bookings,
  payments,
  claims,
  mailLimits,
  openCalcomFor,
  openMoneiFor,
}: {
  env: Env;
  connections: Connections;
  locks: ReturnType<typeof createLocks>;
  bookings: ReturnType<typeof createBookings>;
  payments: ReturnType<typeof createPayments>;
  claims: Pick<Claims, "claim" | "findFields">;
  mailLimits: ReturnType<typeof createMailLimits>;
  openCalcomFor: ReturnType<typeof createCalcomAccess>["openCalcomFor"];
  openMoneiFor: (connection: { moneiKey: string }, deadline: Deadline) => Promise<MoneiClient>;
}) {
  /** Work on one chain: see `runOnConnection`. */
  async function runLocked<T>(
    { connectionId, chainId }: { connectionId: string; chainId: string },
    deadline: Deadline,
    run: (tools: Tools) => Promise<T>,
  ) {
    return runOnConnection({ connections, locks }, { connectionId, key: `chain#${chainId}` }, async (connection) => {
      const { moneiKey, moneiAccountId, mode } = connection;
      if (moneiKey === undefined || moneiAccountId === undefined || mode === undefined) {
        throw new Error("A connection with bookings has no MONEI key");
      }
      const monei = await openMoneiFor({ moneiKey }, deadline);
      let calcom: Promise<CalcomClient> | undefined;
      const openCalcom = () => (calcom ??= openCalcomFor(connection, deadline));
      return run({ connection: { ...connection, moneiKey, moneiAccountId, mode }, monei, openCalcom });
    });
  }

  // Rows and their alerts

  /** With `disconnectedAt`, nothing is written when the merchant signed in again since that disconnect. */
  async function commit(run: Pick<Run, "connection">, rows: RowWrite[], options: { disconnectedAt?: number } = {}) {
    const written = await connections.commitWork(run.connection.connectionId, rows, options);
    if (written !== "written") throw new RowChangedError();
  }

  /**
   * `next`: when the row is worked on again; without it the row has no work left. The row advanced, so
   * its failed tries are over, unless `changes` says otherwise.
   */
  async function save(run: Run, changes: Omit<BookingChanges, "stateAt" | "webhookAt" | "unseenCancelAt">, next: NextWork, rows: RowWrite[] = []) {
    const { row, booking } = run;
    const saved = {
      ...noTries,
      ...changes,
      ...(changes.state && changes.state !== row.state && { stateAt: Date.now() }),
      ...(booking && !isCancelled(booking) && { webhookAt: undefined, unseenCancelAt: findUnseenCancel(row) }),
    };
    await commit(run, [bookings.buildSave(row, saved, next), ...rows]);
    run.row = { ...row, ...saved };
  }

  function isBeforeDeadline({ state, deadlineAt }: BookingRow) {
    return state === "pending" && Date.now() < deadlineAt;
  }

  /** What a stuck row means for support. Undefined while a booker who can pay still has time. */
  function findStuckAlert({ row, connection }: Run) {
    if (isBeforeDeadline(row)) {
      // A test link goes only to the merchant.
      if (connection.mode === "test" || row.linkSentAt !== undefined) return undefined;
      return { kind: "link_not_sent", afterMs: NO_LINK_ALERT_MS };
    }
    if (row.state === "pending") return { kind: "booking_not_ended", since: row.deadlineAt };
    return { kind: isConfirmOwed(row) ? "booking_not_confirmed" : "booking_not_checked" };
  }

  /**
   * The row could not move on: it goes back behind the others, so that a stuck row blocks none. `isMissing`:
   * the last read got a 404. That ends by itself, and then tells what it was.
   */
  async function postpone(run: Run, { isMissing = false, ...reason }: { linkError?: string; isMissing?: boolean } = {}) {
    const { row, connection } = run;
    const retryAt = computeRetryTime(row.attempts);
    const alert = isMissing ? undefined : findStuckAlert(run);
    const { changes, isAlertDue } = buildFailedTry(row, alert);
    // The rows of a connection that must sign in again are not stuck: the sweep reports the connection.
    const tried = connection.status === "needs_reconnect" ? { ...noTries, attempts: changes.attempts } : changes;
    if (alert && isAlertDue && tried === changes) log("critical", alert.kind, getIds(run));
    await save(
      run,
      { ...tried, ...reason },
      { dueAt: isBeforeDeadline(row) ? Math.min(retryAt, row.deadlineAt) : retryAt },
    );
  }

  function getIds({ connection, row }: Pick<Run, "connection" | "row">) {
    return { connectionId: connection.connectionId, uid: row.uid };
  }

  async function raiseDailyAlert({ connectionId }: Connection, kind: string) {
    await raiseAlert(connections, { connectionId, kind, repeatAfter: computeDayStart() });
  }

  /** Also reports a refused key, once a day while the merchant is connected. */
  async function reportFailure(
    event: string,
    { connection, ids }: { connection: Connection; ids: Record<string, string> },
    error: unknown,
  ) {
    logFailure(event, ids, error);
    if (error instanceof MoneiAuthError && connection.disconnectedAt === undefined) {
      await raiseDailyAlert(connection, "monei_key_refused");
    }
  }

  /** Runs work on a row. A failure moves the row back; a row that changed meanwhile is due already. */
  async function guard(work: () => Promise<void>, onFailure: (error: unknown) => Promise<void>) {
    try {
      try {
        await work();
      } catch (error) {
        if (error instanceof RowChangedError) throw error;
        await onFailure(error);
      }
    } catch (error) {
      if (!(error instanceof RowChangedError)) throw error;
    }
  }

  // Reads

  /** Undefined: the booking is gone, see `readKnown`. */
  async function readBooking(run: Run) {
    const calcom = await run.openCalcom();
    const { uid } = run.row;
    run.booking = undefined;
    run.next = undefined;
    const booking = await readKnown(run.row, uid, () => calcom.getBooking(uid));
    if (!booking) return undefined;
    run.booking = booking;
    // Stored at once: every decision below reads these times.
    if (booking.start !== run.row.start) await save(run, computeTerms(run.row, booking.start), { dueAt: Date.now() });
    const { rescheduledToUid } = booking;
    if (rescheduledToUid !== undefined && canMoveOn(run.row)) {
      run.next = await readKnown(run.row, rescheduledToUid, () => calcom.getBooking(rescheduledToUid));
    }
    return booking;
  }

  /** A payment keeps the order id of the booking that it was made for, also when its chain moves on. */
  async function isOurPayment(payment: Payment, { connection, row }: Pick<Run, "connection" | "row">) {
    const isSameCharge =
      payment.accountId === connection.moneiAccountId &&
      payment.livemode === (connection.mode === "live") &&
      payment.amount === row.amount &&
      payment.currency === row.currency;
    if (!isSameCharge || !payment.orderId) return false;
    if (payment.orderId === row.uid) return true;
    return (await bookings.get(connection.connectionId, payment.orderId))?.chainId === row.chainId;
  }

  /** Undefined: there is none, or it is gone, see `readKnown`. */
  async function readCurrentPayment(run: Run) {
    const { paymentId } = run.row;
    if (paymentId === undefined) return undefined;
    run.payment = await readKnown(run.row, paymentId, () => run.monei.getPayment(paymentId));
    if (run.payment && !(await isOurPayment(run.payment, run))) {
      throw new Error("The current payment is not the one this booking made");
    }
    return run.payment;
  }

  // Bookings: the numbers are the rows of the plan's state matrix.

  function settleBooking(run: Run) {
    return guard(
      () => advanceBooking(run),
      async (error) => {
        await reportFailure("booking_failed", { connection: run.connection, ids: getIds(run) }, error);
        await postpone(run, { isMissing: isNotFound(error) });
      },
    );
  }

  /** The payment first: a paid booking must never be closed or declined. */
  async function advanceBooking(run: Run) {
    const payment = isAwaited(run.row.state) ? (run.payment ?? (await readCurrentPayment(run))) : undefined;
    const paymentState = payment && readPaymentState(payment);
    if (paymentState === "paid") await savePaid(run);
    // The merchant gave the money back before we confirmed, so the booking is unpaid again.
    if (paymentState === "refunded" && run.row.state === "paid") {
      await save(run, { state: "pending" }, { dueAt: Date.now() });
    }

    // Its slots stay held until the merchant signs in again.
    if (run.connection.status === "needs_reconnect") return isLongOver(run.row) ? endUnread(run) : postpone(run);
    try {
      await readBooking(run);
    } catch (error) {
      const { failingSince = Date.now() } = run.row;
      const isFailingLong = Date.now() - failingSince >= HOUR_MS;
      if (!(error instanceof CalcomError) || !isFailingLong || !isLongOver(run.row)) throw error;
      log("warning", "booking_not_read", getIds(run), error);
      return endUnread(run);
    }
    await followBooking(run);
  }

  /**
   * Cal.com still does not show the booking, or the one that came after it, days after its start. So no read
   * decides about it any more, and its row must not hold up the purge for good. When only the one that came
   * after it cannot be read, a person must hear of it once: a paid booker can wait there for an answer.
   */
  async function endUnread(run: Run): Promise<void> {
    const { state, start, failingSince = Date.now(), alerts } = run.row;
    if (state === "confirmed_unpaid") return saveAcceptedUnpaid(run);
    if (state === "pending" && (await endUnpaid(run)) === "done") return;
    if (mayOweRefund(run.row)) return postpone(run);
    if (!run.booking) return save(run, {}, {});
    // A scan can give the row work again, so an alert since the row could first end counts too.
    const isTold = (alerts?.booking_not_checked ?? 0) >= Math.min(failingSince, start + UNREAD_END_MS);
    if (!isTold) log("critical", "booking_not_checked", getIds(run));
    return save(run, { alerts: { ...alerts, booking_not_checked: Date.now() } }, {});
  }

  async function followBooking(run: Run): Promise<void> {
    const { booking } = run;
    if (booking?.rescheduledToUid !== undefined) return moveBooking(run, booking.rescheduledToUid);
    if (booking === undefined || isCancelled(booking)) return endBooking(run);
    if (isWaiting(booking)) return answerBooking(run);
    return keepBooking(run);
  }

  /**
   * Rows 4, 10 and 16: the booking was rescheduled, and its chain goes on at the new one, `uid`. From
   * the transaction on, the chain has one row with work, so the money is decided about only once. Row 10a:
   * the payment does not cover the new one, so the chain ends here.
   */
  async function moveBooking(run: Run, uid: string): Promise<void> {
    const { row, booking, next, connection } = run;
    const { connectionId, state, paymentId } = row;
    // `movedTo` on a live row: its money was looked at when the new booking came.
    if (!canMoveOn(row)) return save(run, {}, {});
    if (!next) return endWithNext(run, uid);
    if (next.eventTypeId === undefined) log("warning", "reschedule_type_unknown", getIds(run));
    // Before a look at the row of the new one: it can have its own chain already, and this one ends by its own rule.
    if (!coversBooking(row, next, { ...connection, earlier: booking })) return endBeforeNext(run, uid);
    if (await bookings.get(connectionId, uid)) return endReplaced(run, uid);
    if (state === "confirmed" || state === "cancelled_kept") {
      const money = await readMoney(run);
      // The merchant gave it back in MONEI, so the new booking is not paid for.
      if (state === "confirmed" && money === "refunded") return startNewChain(run, next, { state: "cancelled_refunded" });
      if (state === "cancelled_kept" && money !== "paid") {
        return startNewChain(run, next, { isMoneyLeft: money === "not_shown" });
      }
    }
    await commit(run, [
      ...bookings.buildMove(row, uid, {
        state: state === "cancelled_kept" ? "confirmed" : state,
        terms: computeTerms(row, next.start),
      }),
      ...(paymentId === undefined ? [] : [payments.buildMove(connectionId, paymentId, uid)]),
    ]);

    const moved = await bookings.get(connectionId, uid);
    if (!moved) throw new Error("A moved booking has no row");
    run.row = moved;
    await readBooking(run);
    return followBooking(run);
  }

  /**
   * Row 10a: the new booking, `uid`, is of another event type or host. This one ends like a cancelled one. A
   * claim gives the new one a chain of its own, when it is ours.
   */
  async function endBeforeNext(run: Run, uid: string) {
    return run.row.state === "cancelled_kept" ? save(run, { movedTo: uid }, {}) : endBooking(run);
  }

  /** The new booking, `uid`, is gone, so the chain cannot go there and ends as rows 17a and 17b say. */
  async function endWithNext(run: Run, uid: string) {
    if (run.row.state === "cancelled_kept") return keepGone(run, uid);
    run.booking = undefined;
    return endBooking(run, uid);
  }

  /**
   * Whether the money of a confirmed or a kept booking can pay for the one that came after it. "not_shown":
   * the payment is of another account, or gone.
   */
  async function readMoney(run: Run): Promise<"paid" | "refunded" | "not_shown" | "unknown"> {
    const { connection, row } = run;
    const paymentRow = row.paymentId === undefined ? undefined : await payments.get(row.connectionId, row.paymentId);
    if (paymentRow && !isOfAccount(paymentRow, connection)) return "not_shown";
    const payment = await readCurrentPayment(run);
    if (!payment) return "not_shown";
    const state = readPaymentState(payment);
    return state === "paid" || state === "refunded" ? state : "unknown";
  }

  /**
   * The new booking cannot take over the payment, so it follows row 1. `isMoneyLeft`: the merchant still
   * has the money of the old one, and only a person can give it back.
   */
  async function startNewChain(
    run: Run,
    next: CalcomBooking,
    { state, isMoneyLeft = false }: { state?: "cancelled_refunded"; isMoneyLeft?: boolean },
  ) {
    const { connection, row } = run;
    const { uid } = next;
    const fields = await claims.findFields(connection, next);
    const rows = fields ? [bookings.buildCreate(row.connectionId, uid, fields)] : [];
    if (isMoneyLeft && !isCancelled(next)) {
      log("critical", fields ? "booker_pays_twice" : "kept_payment_not_moved", getIds(run));
    }
    await save(run, { ...(state && { state }), movedTo: uid }, {}, rows);
  }

  /**
   * The new booking, `uid`, has a chain of its own already and asks for its own payment. So the money of
   * this one goes back, whatever the refund rule says. A kept payment was decided about before.
   */
  async function endReplaced(run: Run, uid: string) {
    const { state } = run.row;
    if (state === "cancelled_kept") return save(run, { movedTo: uid }, {});
    if (isAwaitingPayment(state) && (await endUnpaid(run)) === "done") return;
    return startRefund(run);
  }

  /** Rows 3 and 15. `paymentRow`: the payment's own row, when this run came from it. */
  async function savePaid(run: Run, paymentRow?: PaymentRow) {
    const { row } = run;
    const rows = paymentRow ? [payments.buildSave(paymentRow, noTries, {})] : [];
    // Not `confirmed` yet: when the booking is cancelled meanwhile, the money came too late and goes back.
    if (isAwaitingPayment(row.state)) {
      return save(run, { state: "paid" }, { dueAt: Date.now() }, rows);
    }
    if (rows.length > 0) await commit(run, rows);
  }

  /** The booking is cancelled, rejected or gone: rows 5, 11 to 14, 17 and 17b. `goneUid`: as in `keepGone`. */
  async function endBooking(run: Run, goneUid = run.row.uid) {
    const { booking } = run;
    if (!booking && run.row.state === "confirmed") return keepGone(run, goneUid);
    if (isAwaitingPayment(run.row.state) && (await endUnpaid(run)) === "done") return;
    if (run.row.state === "paid") {
      if (!booking) log("critical", "paid_booking_gone", getIds(run));
      return startRefund(run);
    }
    if (run.row.state !== "confirmed" || !booking) return save(run, {}, {});
    const cancelledAt = computeCancelTime(run.row, booking);
    await bookings.saveCancelTime(run.row, cancelledAt);
    if (booking.status === "rejected" || isInRefundTime(run.row, cancelledAt)) return startRefund(run);
    // Its money is decided about: with a booking after it (row 10a), it must not wait for one more.
    return save(run, { state: "cancelled_kept", movedTo: booking.rescheduledToUid }, {});
  }

  /**
   * Row 17a: a confirmed booking that is gone. Its money goes back when a cancel in time was the last thing
   * that we heard. Else only a person can tell, and it is read until its start, as it can come back.
   * `goneUid`: the booking, or the one that came after it.
   */
  async function keepGone(run: Run, goneUid: string) {
    const { alerts, missing, webhookAt, cancelledAt = webhookAt } = run.row;
    const isTold = (alerts?.paid_booking_gone ?? 0) >= (missing?.[goneUid] ?? 0);
    if (!isTold) log("critical", "paid_booking_gone", getIds(run));
    if (cancelledAt !== undefined && isInRefundTime(run.row, cancelledAt)) return startRefund(run);
    const told = isTold ? {} : { alerts: { ...alerts, paid_booking_gone: Date.now() } };
    return save(run, told, { checkAt: computeNextCheck(run.row) });
  }

  /** "paid": the money came first, and is stored on the row. */
  async function endUnpaid(run: Run): Promise<"done" | "paid"> {
    const outcome = await cancelPayment(run);
    if (outcome === "paid") {
      await savePaid(run);
      return "paid";
    }
    await (outcome === "in_progress" ? postpone(run) : closeUnpaid(run));
    return "done";
  }

  /** Cal.com waits for our answer: rows 6, 8 and 23. */
  async function answerBooking(run: Run) {
    const { state, deadlineAt } = run.row;
    if (state === "paid" || state === "confirmed") return confirm(run);
    if (state === "confirmed_unpaid") return saveAcceptedUnpaid(run);
    if (state !== "pending") return save(run, {}, {});
    if (Date.now() >= deadlineAt) return declineUnpaid(run);
    return askForPayment(run);
  }

  /** The booking is accepted: rows 7, 9 and 18. */
  async function keepBooking(run: Run) {
    const { state, deadlineAt } = run.row;
    if (state === "paid" || state === "confirmed") {
      return save(run, { state: "confirmed", isConfirmOwed: undefined }, { checkAt: computeNextCheck(run.row) });
    }
    if (state === "confirmed_unpaid") return saveAcceptedUnpaid(run);
    if (state !== "pending") return save(run, {}, {});
    if (Date.now() < deadlineAt) return askForPayment(run);
    if (run.payment && readPaymentState(run.payment) === "in_progress") return postpone(run);
    return saveAcceptedUnpaid(run);
  }

  /**
   * The rule for a booking that the merchant confirmed by hand and nobody paid in time (row 7): we keep
   * it, and only watch it. Every path that finds such a booking ends here.
   */
  async function saveAcceptedUnpaid(run: Run) {
    const { connectionId, paymentId } = run.row;
    const checkAt = computeNextCheck(run.row);
    // After the start nobody reads the booking again, and its payment can still come in.
    const isLastRead = checkAt === undefined && paymentId !== undefined;
    await save(
      run,
      { state: "confirmed_unpaid" },
      { checkAt },
      isLastRead ? [payments.buildLastRead(connectionId, paymentId)] : [],
    );
  }

  /** Row 8. The answer of the call does not count: the host or an earlier call can have accepted it. */
  async function confirm(run: Run) {
    const calcom = await run.openCalcom();
    try {
      await calcom.confirmBooking(run.row.uid);
    } catch (error) {
      if (!isCalcomRefusal(error)) throw error;
      log("warning", "confirm_refused", getIds(run), error);
    }
    const booking = await readBooking(run);
    if (booking && booking.rescheduledToUid === undefined && isWaiting(booking)) return postpone(run);
    if (booking && booking.rescheduledToUid === undefined && isCancelled(booking)) {
      log("critical", "confirmed_booking_cancelled", getIds(run));
    }
    return followBooking(run);
  }

  /** Row 6. The payment goes first: a booker cannot pay for a booking that we decline. */
  async function declineUnpaid(run: Run): Promise<void> {
    const outcome = await cancelPayment(run);
    if (outcome === "in_progress") return postpone(run);
    if (outcome === "paid") {
      await savePaid(run);
      return followBooking(run);
    }
    const late = await findLatePayment(run);
    if (late === "in_progress") return postpone(run);
    if (late) return takeLatePayment(run, late.paymentRow, late.payment);
    const booking = await readBooking(run);
    // Our decline would turn a booker's cancel into a rejection.
    if (!booking || booking.rescheduledToUid !== undefined || !isWaiting(booking)) return followBooking(run);
    return decline(run, run.row.linkSentAt === undefined ? "no_link" : "unpaid");
  }

  /**
   * A replaced payment that pays for the booking after all, while its own row still waits for a try. A
   * failed read is thrown: until each one is read, nobody knows that the booking is unpaid. The hour of a
   * 404 counts from the read of the payment's own row, which must keep its time.
   */
  async function findLatePayment(run: Run) {
    const { connection, row } = run;
    if ((row.paymentCount ?? 0) < 2) return undefined;
    let isInProgress = false;
    for (const paymentRow of await payments.list(row.connectionId)) {
      const isReplaced = paymentRow.chainId === row.chainId && paymentRow.paymentId !== row.paymentId;
      const isOpen = hasWork(paymentRow) && paymentRow.refund === undefined;
      if (!isReplaced || !isOpen || !isOfAccount(paymentRow, connection)) continue;
      const payment = await readPayment(run, paymentRow);
      if (!payment || !(await isOurPayment(payment, run))) continue;
      const state = readPaymentState(payment);
      if (state === "paid") return { paymentRow, payment };
      isInProgress ||= state === "in_progress";
    }
    return isInProgress ? "in_progress" : undefined;
  }

  async function decline(run: Run, reason: Parameters<typeof getDeclineReason>[0]) {
    const calcom = await run.openCalcom();
    const language = pickCalcomLanguage(run.booking?.booker?.language);
    try {
      await calcom.declineBooking(run.row.uid, getDeclineReason(reason, language));
    } catch (error) {
      // The host can accept it at the same moment.
      if (!isCalcomRefusal(error)) throw error;
      log("warning", "decline_refused", getIds(run), error);
    }
    const booking = await readBooking(run);
    if (!booking || booking.rescheduledToUid !== undefined) return followBooking(run);
    if (isCancelled(booking)) return closeUnpaid(run);
    return isWaiting(booking) ? postpone(run) : saveAcceptedUnpaid(run);
  }

  async function closeUnpaid(run: Run) {
    const { connectionId, paymentId } = run.row;
    const rows = paymentId === undefined ? [] : [payments.buildLastRead(connectionId, paymentId)];
    await save(run, { state: "closed_unpaid" }, {}, rows);
  }

  /** Makes sure that nobody can pay the current payment any more. "paid": the money came first. */
  async function cancelPayment(run: Run): Promise<"closed" | "paid" | "in_progress"> {
    const { payment } = run;
    if (!payment) return "closed";
    let state = readPaymentState(payment);
    if (state === "pending") {
      if ((await run.monei.cancelPayment(payment.id)) === "canceled") {
        run.payment = { ...payment, status: "CANCELED" };
        return "closed";
      }
      // The booker is paying at this moment, or has just paid.
      const current = await readCurrentPayment(run);
      state = current ? readPaymentState(current) : "ended";
    }
    if (state === "paid") return "paid";
    return state === "ended" || state === "refunded" ? "closed" : "in_progress";
  }

  // The payment and its link

  /** Row 23: the booking has time left to be paid. */
  async function askForPayment(run: Run) {
    if (run.row.linkSentAt === undefined) return sendLink(run);
    return save(run, {}, { dueAt: run.row.deadlineAt });
  }

  function getBooker({ booking }: Run) {
    const booker = booking?.booker;
    if (!booker) throw new Error("The booking has no attendee");
    return { ...booker, language: pickCalcomLanguage(booker.language) };
  }

  async function sendLink(run: Run) {
    const { connectionId } = run.connection;
    const booker = getBooker(run);
    const state = run.payment && readPaymentState(run.payment);
    if (state === "in_progress" || state === "refunded") return postpone(run);
    if (state !== "pending") {
      const isFirst = run.row.paymentId === undefined;
      const limit = isFirst && (await mailLimits.findReached(connectionId, booker.email, run.connection.mode));
      if (limit) {
        if (limit === "connection") await raiseDailyAlert(run.connection, "mail_limit_reached");
        return decline(run, "too_many");
      }
      const refusal = await createPayment(run, isFirst ? mailLimits.buildCount(connectionId, booker.email) : []);
      if (refusal) return postpone(run, refusal);
    }

    const { paymentId } = run.row;
    if (paymentId === undefined) throw new Error("The booking has no payment to send");
    try {
      await run.monei.sendPaymentLink(paymentId, { customerEmail: booker.email, language: booker.language });
    } catch (error) {
      if (!isMoneiRefusal(error)) throw error;
      log("warning", "link_refused", getIds(run), error);
      return postpone(run, { linkError: describeMoneiRefusal(error) });
    }
    const linkSentAt = Date.now();
    try {
      await save(run, { linkSentAt, linkError: undefined }, { dueAt: run.row.deadlineAt });
    } catch (error) {
      if (!(error instanceof RowChangedError)) throw error;
      // A mark came in. The row stays due for it, but the booker must not get a second mail.
      await commit(run, [bookings.buildPaymentChange(run.row, { paymentId, linkSentAt })]);
    }
  }

  /**
   * Makes a new payment the current one, with `rows` in the same transaction. Returns why MONEI would
   * not make it. Without the transaction nobody has its link, so it can only expire.
   */
  async function createPayment(
    run: Run,
    rows: RowWrite[],
    { linkSentAt }: { linkSentAt?: number } = {},
  ): Promise<{ linkError: string } | undefined> {
    const { connection, row, monei } = run;
    const { connectionId, moneiAccountId, mode } = connection;
    const { uid, chainId, title, start, amount, currency, deadlineAt, paymentId: previousId } = row;
    const { email, timeZone, language } = getBooker(run);
    const returnUrl = `${env.PUBLIC_BASE_URL}/api/pay/${connectionId}/return?uid=${encodeURIComponent(uid)}`;
    let payment: Payment;
    try {
      payment = await monei.createPayment({
        amount,
        currency,
        orderId: uid,
        description: buildDescription({ title, start, deadlineAt }, { timeZone, language }),
        // Only the address: a name is text that a stranger typed, and MONEI mails it.
        customer: { email },
        allowedPaymentMethods: row.paymentMethods as Parameters<MoneiClient["createPayment"]>[0]["allowedPaymentMethods"],
        expireAt: Math.floor(deadlineAt / 1000),
        autoRecover: false,
        callbackUrl: `${env.PUBLIC_BASE_URL}/api/callbacks/monei/${connectionId}`,
        completeUrl: returnUrl,
        failUrl: returnUrl,
        cancelUrl: returnUrl,
      });
    } catch (error) {
      if (!isMoneiRefusal(error)) throw error;
      log("warning", "payment_refused", getIds(run), error);
      return { linkError: describeMoneiRefusal(error) };
    }
    if (payment.status !== "PENDING") return { linkError: payment.statusMessage ?? `The payment is ${payment.status}` };

    const written = await connections.commitWork(
      connectionId,
      [
        bookings.buildPaymentChange(row, { paymentId: payment.id, linkSentAt }),
        payments.buildCreate(connectionId, payment.id, { uid, chainId, moneiAccountId, mode }),
        ...(previousId === undefined ? [] : [payments.buildLastRead(connectionId, previousId)]),
        ...rows,
      ],
      { account: { moneiAccountId, mode } },
    );
    if (written !== "written") {
      await monei.cancelPayment(payment.id);
      throw written === "account_changed" ? new Error("The MONEI key changed during a payment") : new RowChangedError();
    }
    run.payment = payment;
    run.row = { ...row, ...computePaymentChanges(row, { paymentId: payment.id, linkSentAt }) };
    return undefined;
  }

  // Refunds and payment rows

  /** Rows 11 to 13. */
  async function startRefund(run: Run) {
    const { connectionId, paymentId } = run.row;
    if (paymentId === undefined) throw new Error("A paid booking has no payment");
    await save(run, { state: "cancelled_refunded" }, {}, [payments.buildRefundStart(connectionId, paymentId)]);
    await settlePayment(run, paymentId);
  }

  /** The work on a payment's own row: a callback, a refund that is owed, or a last read. */
  async function settlePayment(run: Run, paymentId: string) {
    const { connectionId } = run.connection;
    const paymentRow = await payments.get(connectionId, paymentId);
    if (!paymentRow) return;
    const ids = { connectionId, uid: paymentRow.uid, paymentId };
    await guard(
      () => (paymentRow.refund === undefined ? advancePayment(run, paymentRow) : refund(run, paymentRow)),
      async (error) => {
        await reportFailure("payment_failed", { connection: run.connection, ids }, error);
        const isUrgent = paymentRow.duePK !== undefined;
        const isKeyGone = error instanceof MoneiAuthError && run.connection.disconnectedAt !== undefined;
        // A booking that waits for its money cannot end before each of its payments is read.
        const isNeeded = isUrgent || (isAwaitingPayment(run.row.state) && hasWork(run.row));
        if (isKeyGone && !isNeeded) return postponeLastRead(run, paymentRow);
        await postponePayment(run, paymentRow, { isUrgent });
      },
    );
  }

  /**
   * The merchant left and MONEI refuses their key, which nobody replaces any more. The read is only a
   * precaution: a callback of money that comes late makes the row due, and then it is reported. A sign-in since the
   * read stops the end: the merchant can store a new key.
   */
  async function postponeLastRead(run: Run, paymentRow: PaymentRow) {
    const keyRefusals = (paymentRow.keyRefusals ?? 0) + 1;
    if (keyRefusals < MAX_KEY_REFUSALS) return postponePayment(run, paymentRow, { isUrgent: false, keyRefusals });
    const { connectionId, uid, paymentId } = paymentRow;
    log("warning", "last_read_given_up", { connectionId, uid, paymentId });
    const { disconnectedAt } = run.connection;
    return savePayment(run, paymentRow, {}, {}, { disconnectedAt });
  }

  /**
   * `next` and the failed tries: as in `save`. The refusals in a row are over too, unless `changes` says otherwise.
   * `options`: as in `commit`.
   */
  async function savePayment(
    run: Run,
    paymentRow: PaymentRow,
    changes: PaymentChanges,
    next: NextWork,
    options: { disconnectedAt?: number } = {},
  ) {
    await commit(run, [payments.buildSave(paymentRow, { ...noTries, refusals: undefined, ...changes }, next)], options);
  }

  /**
   * The payment could not be settled now. `isUrgent`: the booker or the merchant waits for it. `refusals`:
   * how many times in a row MONEI refused its refund, when that is why. `keyRefusals`: the same for our key.
   */
  async function postponePayment(
    run: Run,
    paymentRow: PaymentRow,
    { isUrgent, refusals, keyRefusals }: { isUrgent: boolean; refusals?: number; keyRefusals?: number },
  ) {
    const { paymentId, uid, refund: refundState, attempts } = paymentRow;
    const kind = refundState === undefined ? "payment_not_settled" : "refund_not_done";
    const { changes, isAlertDue } = buildFailedTry(paymentRow, { kind });
    const retryAt = computeRetryTime(attempts);
    if (isAlertDue) log("critical", kind, { connectionId: run.connection.connectionId, uid, paymentId });
    await savePayment(
      run,
      paymentRow,
      { ...changes, refusals, keyRefusals },
      isUrgent ? { dueAt: retryAt } : { checkAt: retryAt },
    );
  }

  function readPayment({ monei }: Run, paymentRow: PaymentRow) {
    return readKnown(paymentRow, paymentRow.paymentId, () => monei.getPayment(paymentRow.paymentId));
  }

  /** Rows 3, 15 and 19 to 22. */
  async function advancePayment(run: Run, paymentRow: PaymentRow): Promise<void> {
    const { row, connection } = run;
    const { connectionId, paymentId } = paymentRow;
    const isCurrent = row.paymentId === paymentId;
    // The refund rule decided about the money of a confirmed booking already.
    const isDecided = isCurrent && !isAwaited(row.state) && row.state !== "closed_unpaid";

    // Our key does not open another account, so a 404 of its payment is no failed read.
    const isReadable = isOfAccount(paymentRow, connection);
    const payment = isReadable ? await readPayment(run, paymentRow) : undefined;
    if (!payment || !(await isOurPayment(payment, run))) {
      // Money can have come in that we cannot see.
      const isMoneyLost = !payment && !isDecided;
      const kind = isReadable && !payment ? "payment_gone" : "payment_not_ours";
      log(isMoneyLost ? "critical" : "warning", kind, { ...getIds(run), paymentId });
      return savePayment(run, paymentRow, {}, {});
    }

    const state = readPaymentState(payment);
    if (state === "paid") {
      if (isDecided) return savePayment(run, paymentRow, {}, {});
      if (isCurrent && isAwaited(row.state)) {
        run.payment = payment;
        await savePaid(run, paymentRow);
        return settleBooking(run);
      }
      if (isAwaitingPayment(row.state)) {
        await readCurrentPayment(run);
        const outcome = await cancelPayment(run);
        if (outcome === "in_progress") return postponePayment(run, paymentRow, { isUrgent: true });
        if (outcome === "closed") return takeLatePayment(run, paymentRow, payment);
        // Both were paid: the booking keeps the current one.
      }
      await commit({ connection }, [payments.buildRefundStart(connectionId, paymentId)]);
      return settlePayment(run, paymentId);
    }
    if (state === "refunded") return savePayment(run, paymentRow, {}, {});
    if (state === "ended") {
      const isLastRead = paymentRow.duePK === undefined;
      return savePayment(run, paymentRow, {}, isLastRead ? {} : { checkAt: Date.now() + LAST_READ_MS });
    }
    // The booking's row reads its current payment itself, as long as it has work.
    if (isCurrent && hasWork(row)) return savePayment(run, paymentRow, {}, {});
    // The bank decides about money: this is no last read any more.
    return postponePayment(run, paymentRow, { isUrgent: true });
  }

  /**
   * Row 19, while the booking still waits for its money: the replaced payment becomes the current one
   * again. MONEI takes one payment for an order, so nobody could pay another one for this booking.
   */
  async function takeLatePayment(run: Run, paymentRow: PaymentRow, payment: Payment) {
    const { connectionId, paymentId: replacedId } = run.row;
    await save(run, { state: "paid", paymentId: payment.id }, { dueAt: Date.now() }, [
      payments.buildSave(paymentRow, noTries, {}),
      ...(replacedId === undefined ? [] : [payments.buildLastRead(connectionId, replacedId)]),
    ]);
    run.payment = payment;
    return settleBooking(run);
  }

  async function refund(run: Run, paymentRow: PaymentRow): Promise<void> {
    if (paymentRow.refund !== "refunding") return savePayment(run, paymentRow, {}, {});
    const { monei, connection } = run;
    const { paymentId } = paymentRow;
    if (!isOfAccount(paymentRow, connection)) {
      throw new Error("The payment to refund belongs to another MONEI account");
    }

    // What is left after a new read: an earlier refund without an answer may have worked.
    const payment = await readPayment(run, paymentRow);
    if (!payment) return fail();
    if (isPaidBack(payment)) return finish();
    let refusal: unknown;
    if (readPaymentState(payment) === "paid") {
      try {
        await monei.refundPayment(paymentId, payment.amount - (payment.refundedAmount ?? 0));
        return await finish();
      } catch (error) {
        if (!isMoneiRefusal(error)) throw error;
        refusal = error;
      }
      // The merchant can refund at the same moment.
      const current = await readPayment(run, paymentRow);
      if (current && isPaidBack(current)) return finish();
    }
    // Without a refusal, MONEI does not show the payment as paid: that can be as temporary as a refusal.
    const refusals = (paymentRow.refusals ?? 0) + 1;
    if (refusals >= MAX_REFUND_REFUSALS) return fail(refusal);
    log("warning", "refund_refused", { ...getIds(run), paymentId }, refusal);
    return postponePayment(run, paymentRow, { isUrgent: true, refusals });

    function fail(error?: unknown) {
      log("critical", "refund_failed", { ...getIds(run), paymentId }, error);
      return savePayment(run, paymentRow, { refund: "refund_failed" }, {});
    }

    function finish() {
      return savePayment(run, paymentRow, { refund: "refunded" }, {});
    }
  }

  // Entry points

  /** Works on a stored booking. "held": another worker does, and the row stays due. */
  async function runBooking(connectionId: string, uid: string, deadline: Deadline) {
    const known = await bookings.get(connectionId, uid);
    if (!known) return "gone" as const;
    return runLocked(known, deadline, async (tools) => {
      const row = await bookings.findLive(connectionId, uid);
      if (row) await settleBooking({ ...tools, row });
    });
  }

  async function runPayment(connectionId: string, paymentId: string, deadline: Deadline) {
    const known = await payments.get(connectionId, paymentId);
    if (!known) return;
    await runLocked(known, deadline, async (tools) => {
      // The chain can move on until the lock is ours, and a replaced payment does not move with it.
      const row = await bookings.findLive(connectionId, known.uid);
      if (!row) throw new Error("A payment has no booking");
      await settlePayment({ ...tools, row }, paymentId);
    });
  }

  async function handleNewBooking(connectionId: string, uid: string, deadline: Deadline) {
    const connection = await connections.get(connectionId);
    if (!connection || connection.purgingAt !== undefined) return;
    const calcom = await openCalcomFor(connection, deadline);
    const booking = await calcom.getBooking(uid);
    const { dueUid } = await claims.claim(connection, booking, calcom);
    if (dueUid === undefined) return;
    await runBooking(connectionId, dueUid, deadline);
    if (dueUid === uid) return;
    // The earlier booking can have left it to a chain of its own, which has another lock, or moved to
    // another booking that came after it.
    const row = await bookings.get(connectionId, uid);
    const ownUid = row ? row.chainId : (await claims.claim(connection, booking, calcom)).dueUid;
    if (ownUid === uid) await runBooking(connectionId, uid, deadline);
  }

  function buildPage({ connection, row, payment }: Pick<Run, "connection" | "row" | "payment">): PayPage {
    if (row.state === "paid" || row.state === "confirmed" || row.state === "confirmed_unpaid") {
      return { page: "booking", url: `${env.CALCOM_APP_URL}/booking/${encodeURIComponent(row.uid)}` };
    }
    const state = payment && readPaymentState(payment);
    // Paid, but its booking is not settled yet.
    if (row.state === "pending" && state === "paid") return { page: "processing" };
    if (row.state !== "pending" || Date.now() >= row.deadlineAt || state === "refunded") return { page: "closed" };
    if (connection.disconnectedAt !== undefined || connection.status === "needs_reconnect") return { page: "paused" };
    if (!payment || state === "ended") {
      return { page: (row.paymentCount ?? 0) < MAX_CHAIN_PAYMENTS ? "retry" : "closed" };
    }
    const url = state === "pending" ? getPayUrl(payment) : undefined;
    return url === undefined ? { page: "processing" } : { page: "pay", url };
  }

  /** A visit of the booker: a held lock is tried again, and a failure becomes a page. */
  async function runVisit(
    { connectionId, uid }: { connectionId: string; uid: string },
    deadline: Deadline,
    visit: (run: Run) => Promise<PayPage>,
  ): Promise<PayPage> {
    const known = await bookings.get(connectionId, uid);
    if (!known) return { page: "unknown" };
    try {
      for (let attempt = 1; ; attempt += 1) {
        const outcome = await runLocked(known, deadline, async (tools): Promise<PayPage> => {
          // The first mail of a chain leads to the uid that it had then.
          const row = await bookings.findLive(connectionId, uid);
          return row ? visit({ ...tools, row }) : { page: "unknown" };
        });
        if (outcome === "gone") return { page: "unknown" };
        if (outcome !== "held") return outcome.value;
        if (attempt === VISIT_LOCK_TRIES) return { page: "processing" };
        await sleep(VISIT_LOCK_WAIT_MS);
      }
    } catch (error) {
      if (error instanceof RowChangedError) return { page: "processing" };
      if (!isUpstreamFailure(error)) throw error;
      log("warning", "pay_visit_failed", { connectionId, uid }, error);
      return { page: "unavailable" };
    }
  }

  /** The current payment of a pending booking; a paid one is settled first. */
  async function settleVisit(run: Run) {
    if (run.row.state !== "pending") return;
    const payment = await readCurrentPayment(run);
    if (payment && readPaymentState(payment) === "paid") await settleBooking(run);
  }

  return {
    /**
     * A Cal.com webhook about a booking, known or new. `isCancel`: the trigger says that it was
     * cancelled or rejected, so its arrival can count as the cancel time.
     */
    async onBookingChanged(connectionId: string, uid: string, { isCancel }: { isCancel: boolean }, deadline: Deadline) {
      const arrival = isCancel ? { webhookAt: Date.now() } : {};
      let marked = await bookings.markDue(connectionId, uid, arrival);
      if (marked !== "written") {
        if (!(await bookings.get(connectionId, uid))) await handleNewBooking(connectionId, uid, deadline);
        // The row can be there since a moment ago, and only this webhook tells when the cancel came.
        if (isCancel) marked = await bookings.markDue(connectionId, uid, arrival);
      }
      if (marked === "written") await runBooking(connectionId, uid, deadline);
    },

    /** A MONEI callback. Only the id is taken from it: the payment is read with the connection's key. */
    async onMoneiResult(
      connectionId: string,
      paymentId: string,
      deadline: Deadline,
    ): Promise<"unknown_connection" | "unknown_payment" | "accepted"> {
      if (!(await connections.get(connectionId))) return "unknown_connection";
      if (!(await payments.get(connectionId, paymentId))) return "unknown_payment";
      // Unchanged: its refund has started, and nothing in a callback changes that.
      const marked = await payments.markDue(connectionId, paymentId);
      if (marked === "written") await runPayment(connectionId, paymentId, deadline);
      return "accepted";
    },

    /** The booker comes back from the MONEI page. */
    async onReturn(connectionId: string, uid: string, deadline: Deadline): Promise<PayPage> {
      return runVisit({ connectionId, uid }, deadline, async (run) => {
        await settleVisit(run);
        return buildPage(run);
      });
    },

    /** The booker asks for a new payment. A current one that can still be paid is shown again instead. */
    async onRetry(connectionId: string, uid: string, deadline: Deadline): Promise<PayPage> {
      return runVisit({ connectionId, uid }, deadline, async (run) => {
        await settleVisit(run);
        const known = buildPage(run);
        if (known.page !== "retry") return known;

        const booking = await readBooking(run);
        if (!booking || booking.rescheduledToUid !== undefined || isCancelled(booking)) {
          await settleBooking(run);
          return buildPage(run);
        }
        // The read took time, and can have shown an earlier start.
        const current = buildPage(run);
        if (current.page !== "retry") return current;
        // The booker is on the page now, so no link mail is needed any more.
        const refusal = await createPayment(run, [], { linkSentAt: run.row.linkSentAt ?? Date.now() });
        return refusal ? { page: "unavailable" } : buildPage(run);
      });
    },

    // For the rows of the sweep's lists.
    runBooking,
    runPayment,
  };
}

export type BookingPayments = ReturnType<typeof createBookingPayments>;
