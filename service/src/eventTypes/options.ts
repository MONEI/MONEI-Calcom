// No imports: the settings page uses this file too.

/** The two-decimal currencies: `amount` is in hundredths, and the price line and the payment must agree. */
export const currencies = ["EUR", "USD", "GBP", "CHF", "SEK", "DKK", "PLN"] as const;

export const paymentMethods = ["card", "bizum", "applePay", "googlePay"] as const;
export type PaymentMethod = (typeof paymentMethods)[number];

export const MAX_REFUND_HOURS = 720;

/**
 * - `enabling`, `restoring`: the setup or its removal is not complete; the sweep finishes it.
 * - `broken`: Cal.com did not accept our settings again after a change.
 * - `stopped`: restored because the type cannot take payments any more; kept to show why.
 */
export const eventTypeStatuses = ["enabling", "ok", "broken", "restoring", "stopped"] as const;
export type EventTypeStatus = (typeof eventTypeStatuses)[number];
