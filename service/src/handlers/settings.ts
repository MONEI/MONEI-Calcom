import { z } from "zod";
import { NO_LINK_ALERT_MS } from "../bookings/bookingPayments.ts";
import { CalcomError } from "../calcom/errors.ts";
import type { BookingRow } from "../db/bookings.ts";
import type { Connection } from "../db/connections.ts";
import type { EventTypeRow } from "../db/eventTypes.ts";
import type { PaymentRow } from "../db/payments.ts";
import { reasonTexts } from "../eventTypes/eventTypes.ts";
import { fail, failUpstream, readBody, respondJson, respondOutcome } from "../http/respond.ts";
import { log } from "../log.ts";
import { type AppContext, createRequestDeadline } from "./context.ts";

const MAX_BOOKINGS = 100;
const PAYMENT_PAGE_URL = "https://secure.monei.com/payments";

const eventTypeIdSchema = z
  .string()
  .regex(/^[1-9]\d{0,14}$/)
  .transform(Number);

type CalcomTypes = Awaited<ReturnType<AppContext["eventTypeSetup"]["listEligible"]>>;
/** Whether Cal.com showed us the event types. `needs_reconnect`: it will not before a new sign-in. */
type CalcomAnswer = { calcom: "ok" | "needs_reconnect" | "unavailable"; types: CalcomTypes };

async function readCalcomTypes(ctx: AppContext, connection: Connection): Promise<CalcomAnswer> {
  if (connection.status === "needs_reconnect") return { calcom: "needs_reconnect", types: [] };
  try {
    return { calcom: "ok", types: await ctx.eventTypeSetup.listEligible(connection, createRequestDeadline()) };
  } catch (error) {
    if (!(error instanceof CalcomError)) throw error;
    log("warning", "event_types_not_listed", { connectionId: connection.connectionId }, error);
    return { calcom: error.kind === "reconnect" ? "needs_reconnect" : "unavailable", types: [] };
  }
}

function buildPaymentsView({ status, reason, amount, currency, paymentMethods, refundHoursBefore }: EventTypeRow) {
  return {
    status,
    reason: reason && reasonTexts[reason],
    amount,
    currency,
    paymentMethods,
    refundHoursBefore: refundHoursBefore ?? null,
  };
}

/**
 * The merchant's event types: `unavailable` says why one cannot take payments, and `payments` is there when
 * one does, did, or is on the way. Without Cal.com, only these last ones: the merchant must still see what
 * is on.
 */
export async function listEventTypes(_request: Request, ctx: AppContext, connection: Connection) {
  const { calcom, types } = await readCalcomTypes(ctx, connection);
  const rows = new Map((await ctx.eventTypes.list(connection.connectionId)).map((row) => [row.eventTypeId, row]));
  const listed = types.map(({ id, title, reason }) => {
    const row = rows.get(id);
    rows.delete(id);
    return { id, title, unavailable: reason && reasonTexts[reason], payments: row && buildPaymentsView(row) };
  });
  const others = [...rows.values()].map((row) => ({
    id: row.eventTypeId,
    title: row.title,
    unavailable: calcom === "ok" ? reasonTexts.deleted : undefined,
    payments: buildPaymentsView(row),
  }));
  return respondJson({ calcom, eventTypes: [...listed, ...others] });
}

type Target = { connectionId: string; eventTypeId: number };

/** A route on one event type of the connection, by the id in its path. */
function buildEventTypeRoute(change: (request: Request, ctx: AppContext, target: Target) => Promise<Response>) {
  return async (request: Request, ctx: AppContext, { connectionId }: Connection, param: string) => {
    const eventTypeId = eventTypeIdSchema.safeParse(param).data;
    if (eventTypeId === undefined) return fail(404, "Unknown event type.");
    return change(request, ctx, { connectionId, eventTypeId });
  };
}

function buildIds({ connectionId, eventTypeId }: Target) {
  return { connectionId, eventTypeId: String(eventTypeId) };
}

/** Turns payments on, or changes the settings of an event type that is on: `enable` decides which. */
export const enableEventType = buildEventTypeRoute(async (request, ctx, target) => {
  const settings = await readBody(request, z.unknown());
  try {
    return respondOutcome(await ctx.eventTypeSetup.enable({ ...target, settings }, createRequestDeadline()));
  } catch (error) {
    // "Try again later" is wrong here: Cal.com refuses the same settings again.
    if (error instanceof CalcomError && error.kind === "refused") {
      log("warning", "event_type_enable_failed", buildIds(target), error);
      return fail(
        502,
        "The MONEI settings for this event type could not be saved in Cal.com. Check the event type there, then try again.",
      );
    }
    return failUpstream("event_type_enable_failed", buildIds(target), error);
  }
});

export const disableEventType = buildEventTypeRoute(async (_request, ctx, target) => {
  try {
    return respondOutcome(await ctx.eventTypeSetup.disable(target, createRequestDeadline()));
  } catch (error) {
    return failUpstream("event_type_disable_failed", buildIds(target), error);
  }
});

function buildBookingView(row: BookingRow, chainPayments: PaymentRow[], { status }: Connection) {
  const { uid, title, start, amount, currency, state, deadlineAt, linkSentAt, linkError, paymentId, createdAt } = row;
  // A payment without access to Cal.com could not confirm the booking.
  const isPayable = state === "pending" && Date.now() < deadlineAt && status === "active";
  return {
    uid,
    title,
    start,
    amount,
    currency,
    state,
    deadlineAt,
    linkSentAt,
    linkError,
    /** The first link mail is still on its way, and nothing is wrong yet. */
    isSendingLink:
      isPayable && linkSentAt === undefined && linkError === undefined && Date.now() < createdAt + NO_LINK_ALERT_MS,
    /** For the merchant to send to the booker again. */
    payUrl: isPayable && paymentId !== undefined ? `${PAYMENT_PAGE_URL}/${encodeURIComponent(paymentId)}` : undefined,
    isRefunding: chainPayments.some(({ refund }) => refund === "refunding"),
    /** MONEI payment ids: the merchant refunds them by hand. */
    failedRefunds: chainPayments.filter(({ refund }) => refund === "refund_failed").map((payment) => payment.paymentId),
  };
}

/**
 * The latest bookings, each chain at the booking that it is at now, and every older one that waits for its
 * payment or has a failed refund. A refund can
 * be owed for any payment of the chain, not only for the current one.
 */
export async function listBookings(_request: Request, ctx: AppContext, connection: Connection) {
  const { connectionId } = connection;
  const [rows, payments] = await Promise.all([ctx.bookings.list(connectionId), ctx.payments.list(connectionId)]);
  const paymentsByChain = Map.groupBy(payments, ({ chainId }) => chainId);
  const bookings = rows
    .filter(({ state }) => state !== "moved")
    .toSorted((a, b) => b.createdAt - a.createdAt)
    .map((row) => buildBookingView(row, paymentsByChain.get(row.chainId) ?? [], connection))
    .filter(
      ({ state, failedRefunds }, index) => index < MAX_BOOKINGS || state === "pending" || failedRefunds.length > 0,
    );
  return respondJson({ bookings });
}
