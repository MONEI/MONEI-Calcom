import { z } from "zod";
import { connectionIdSchema } from "../db/connections.ts";
import { paymentIdSchema } from "../db/payments.ts";
import { readBody } from "../http/respond.ts";
import { type AppContext, createRequestDeadline } from "./context.ts";

const callbackBody = z.object({ id: paymentIdSchema });

const statuses = { unknown_connection: 204, unknown_payment: 401, accepted: 200 };

/**
 * MONEI's payment callback. Only the payment id is taken from the body, and the payment is read with the
 * connection's key. A 2xx is final for MONEI; a failure to store the callback is thrown, so that the
 * entry answers 500 and MONEI sends it again.
 */
export async function receiveMoneiCallback(request: Request, ctx: AppContext, connectionId: string) {
  if (!connectionIdSchema.safeParse(connectionId).success) return respond("unknown_connection");
  const body = await readBody(request, callbackBody);
  if (!body) return respond("unknown_payment");
  return respond(await ctx.bookingPayments.onMoneiResult(connectionId, body.id, createRequestDeadline()));
}

function respond(result: keyof typeof statuses) {
  return new Response(null, { status: statuses[result] });
}
