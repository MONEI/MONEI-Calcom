import type { Payment } from "@monei-js/node-sdk";
import type { CalcomBooking } from "../calcom/schemas.ts";
import type { BookingRow } from "../db/bookings.ts";
import { isEnded } from "./states.ts";

const HOUR_MS = 60 * 60_000;
const DAY_MS = 24 * HOUR_MS;
const CLOSE_TO_START_MS = 48 * HOUR_MS;

// A cancel webhook and a read can cross, so the arrival counts until a read this long after it.
const UNSEEN_CANCEL_MS = HOUR_MS;

type PaymentState = "paid" | "pending" | "ended" | "refunded" | "in_progress";

/** `in_progress`: the money can still arrive, so nothing may be cancelled or declined. */
export function readPaymentState({ status }: Pick<Payment, "status">): PaymentState {
  switch (status) {
    case "SUCCEEDED":
    case "PAID_OUT":
    // The merchant can refund a part before we read the payment.
    case "PARTIALLY_REFUNDED":
      return "paid";
    case "PENDING":
      return "pending";
    case "FAILED":
    case "CANCELED":
    case "EXPIRED":
      return "ended";
    case "REFUNDED":
      return "refunded";
    default:
      return "in_progress";
  }
}

const noPayPage = new Set<string | undefined>(["COMPLETE", "CHALLENGE", "FRICTIONLESS_CHALLENGE", "BIZUM_CHALLENGE"]);

/** The page where the booker can pay; absent while the bank asks them to confirm. */
export function getPayUrl({ nextAction }: Payment) {
  return noPayPage.has(nextAction?.type) ? undefined : nextAction?.redirectUrl;
}

/** Also a booking that Cal.com does not have any more (undefined). */
export function isCancelled(booking: CalcomBooking | undefined) {
  return booking === undefined || booking.status === "cancelled" || booking.status === "rejected";
}

/** Whether the booking still waits for our answer. */
export function isWaiting({ status }: CalcomBooking) {
  return status === "pending" || status === "awaiting_host";
}

/** Whether the chain of a booking can still go on to another booking that comes after it. */
export function canMoveOn({ state, movedTo }: BookingRow) {
  return !isEnded(state) && movedTo === undefined;
}

/**
 * Whether the payment and the terms of `row` also count for `next`, the booking that came after it: only for
 * the same event type and host. `earlier` is the booking of `row`, as last read. A booking has no event type
 * when it was deleted, or when it never had one. While Cal.com shows the type of `earlier`, that type is not
 * deleted, so `next` is not of it. Else nothing says that it is another one, and the booker keeps the payment.
 */
export function coversBooking(
  { eventTypeId }: BookingRow,
  next: CalcomBooking,
  { calcomUserId, earlier }: { calcomUserId: number; earlier?: CalcomBooking },
) {
  if (!next.hostIds.includes(calcomUserId)) return false;
  if (next.eventTypeId === undefined) return earlier?.eventTypeId === undefined;
  return next.eventTypeId === eventTypeId;
}

/**
 * When a booking that Cal.com shows as cancelled was cancelled. Who did it does not count: `updatedAt` can
 * move later, and a webhook can come late.
 */
export function computeCancelTime(
  { cancelledAt, webhookAt, unseenCancelAt }: BookingRow,
  { updatedAt }: CalcomBooking,
) {
  if (cancelledAt !== undefined) return cancelledAt;
  const times = [updatedAt, webhookAt, unseenCancelAt].filter((time) => time !== undefined);
  return times.length > 0 ? Math.min(...times) : Date.now();
}

/** The arrival of a cancel webhook that still counts when a read shows no cancel now. */
export function findUnseenCancel({ webhookAt, unseenCancelAt }: BookingRow) {
  return [unseenCancelAt, webhookAt].find((time) => time !== undefined && Date.now() - time < UNSEEN_CANCEL_MS);
}

/** Whether the booking is paid and can still wait for our confirm. */
export function isConfirmOwed({ state, isConfirmOwed: isOwedAfterMove }: BookingRow) {
  return state === "paid" || (state === "confirmed" && isOwedAfterMove === true);
}

/**
 * Whether the booker can have money to get back for a booking that we cannot read: we never confirmed it, or a
 * cancel came that no read showed. Only a person can tell, so such a row never ends by itself.
 */
export function mayOweRefund(row: BookingRow) {
  return isConfirmOwed(row) || (row.state === "confirmed" && (row.webhookAt ?? row.cancelledAt) !== undefined);
}

/** Whether the refund rule pays back a confirmed booking that was cancelled then. */
export function isInRefundTime({ refundCutoffAt }: BookingRow, cancelledAt: number) {
  return refundCutoffAt !== undefined && cancelledAt <= refundCutoffAt;
}

/**
 * The times that follow from the start of a booking. A reschedule can bring the deadline and the refund
 * cutoff of the chain forward, never back.
 */
export function computeTerms(
  {
    deadlineAt,
    refundHoursBefore,
    refundCutoffAt = Infinity,
  }: Pick<BookingRow, "deadlineAt" | "refundHoursBefore" | "refundCutoffAt">,
  start: number,
) {
  return {
    start,
    deadlineAt: Math.min(deadlineAt, start),
    refundCutoffAt:
      refundHoursBefore === undefined ? undefined : Math.min(refundCutoffAt, start - refundHoursBefore * HOUR_MS),
  };
}

/**
 * When to read a confirmed booking again. Undefined after its start: that read was the last one, unless a
 * cancel webhook came a moment ago.
 */
export function computeNextCheck(row: BookingRow) {
  const regularAt = computeRegularCheck(row);
  const unseenCancelAt = findUnseenCancel(row);
  if (unseenCancelAt === undefined) return regularAt;
  return Math.min(unseenCancelAt + UNSEEN_CANCEL_MS, regularAt ?? Infinity);
}

function computeRegularCheck({ start }: BookingRow) {
  const now = Date.now();
  if (now >= start) return undefined;
  const closeAt = start - CLOSE_TO_START_MS;
  return now < closeAt ? Math.min(now + DAY_MS, closeAt) : Math.min(now + HOUR_MS, start);
}
