import type { BookingFields } from "../../src/db/bookings.ts";
import type { PaymentFields } from "../../src/db/payments.ts";
import type { AppContext } from "../../src/handlers/context.ts";

/** A 50 EUR booking on 2027-03-01 10:00 UTC with a 24 h refund rule. */
export const bookingFields: BookingFields = {
  chainId: "bkFirst",
  eventTypeId: 101,
  start: Date.UTC(2027, 2, 1, 10),
  title: "Consultation",
  amount: 5000,
  currency: "EUR",
  paymentMethods: ["card", "bizum"],
  refundHoursBefore: 24,
  refundCutoffAt: Date.UTC(2027, 1, 28, 10),
  deadlineAt: Date.UTC(2027, 1, 1, 12),
};

export const paymentFields: PaymentFields = {
  uid: "bkFirst",
  chainId: "bkFirst",
  moneiAccountId: "acct-rows",
  mode: "test",
};

/** A payment row with no work yet. */
export async function seedPayment(
  { connections, payments }: AppContext,
  connectionId: string,
  paymentId: string,
  fields: PaymentFields = paymentFields,
) {
  const written = await connections.commitWork(connectionId, [payments.buildCreate(connectionId, paymentId, fields)]);
  if (written !== "written") throw new Error("The payment row was not written");
}
