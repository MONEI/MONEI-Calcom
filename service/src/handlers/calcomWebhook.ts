import { z } from "zod";
import { WEBHOOK_TRIGGERS } from "../calcom/client.ts";
import { verifiesCalcomSignature } from "../calcom/signature.ts";
import { bookingUidSchema } from "../db/bookings.ts";
import { connectionIdSchema } from "../db/connections.ts";
import { Deadline } from "../deadline.ts";
import { failUpstream, readBody } from "../http/respond.ts";
import { log } from "../log.ts";
import type { AppContext } from "./context.ts";

// Cal.com gives up after about 20 s and sends the webhook again. A token refresh starts only with 9 s
// left, after a first call of up to 5 s.
const WEBHOOK_BUDGET_MS = 15_000;

const webhookBody = z.object({
  triggerEvent: z.enum(WEBHOOK_TRIGGERS),
  payload: z.object({ uid: bookingUidSchema }),
});

/**
 * A Cal.com booking event of one connection, also a disconnected one: it can still owe refunds. The
 * body only says which booking to read again. A known booking is stored as due before any call, so its
 * failures are left to the sweep. Only a booking with no row yet needs Cal.com to send the event again.
 */
export async function receiveCalcomWebhook(request: Request, ctx: AppContext, connectionId: string) {
  const connection = connectionIdSchema.safeParse(connectionId).success
    ? await ctx.connections.get(connectionId)
    : undefined;
  if (!connection) return new Response("Not found", { status: 404 });

  const isSigned = verifiesCalcomSignature({
    rawBody: new Uint8Array(await request.clone().arrayBuffer()),
    header: request.headers.get("x-cal-signature-256"),
    secret: await ctx.secrets.decrypt(connection.webhookSecret),
  });
  if (!isSigned) return new Response(null, { status: 401 });

  const body = await readBody(request, webhookBody);
  if (!body) {
    log("warning", "calcom_webhook_ignored", { connectionId });
    return new Response(null, { status: 200 });
  }
  const { triggerEvent, payload } = body;
  const isCancel = triggerEvent === "BOOKING_CANCELLED" || triggerEvent === "BOOKING_REJECTED";
  try {
    await ctx.bookingPayments.onBookingChanged(connectionId, payload.uid, { isCancel }, new Deadline(WEBHOOK_BUDGET_MS));
  } catch (error) {
    return failUpstream("calcom_webhook_failed", { connectionId, uid: payload.uid }, error);
  }
  return new Response(null, { status: 200 });
}
