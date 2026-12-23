// No imports: the settings page uses this file too.

export const bookingStates = [
  "pending",
  "paid",
  "confirmed",
  "confirmed_unpaid",
  "closed_unpaid",
  "cancelled_refunded",
  "cancelled_kept",
  "moved",
] as const;
export type BookingState = (typeof bookingStates)[number];

/**
 * The booking is over and nobody's money counts for it any more. `cancelled_kept` is not here: a booker
 * who rebooks after the host's "Request reschedule" takes over its payment.
 */
export const endedStates = ["closed_unpaid", "cancelled_refunded"] as const satisfies BookingState[];

export function isEnded(state: BookingState) {
  return endedStates.some((ended) => ended === state);
}

/** Whether we have no money for the booking yet, and it can still come in. */
export function isAwaitingPayment(state: BookingState) {
  return state === "pending" || state === "confirmed_unpaid";
}

/** Whether the booking still waits for its money or for our confirm. */
export function isAwaited(state: BookingState) {
  return state === "paid" || isAwaitingPayment(state);
}
