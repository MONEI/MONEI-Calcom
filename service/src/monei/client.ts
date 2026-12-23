import { type CreatePaymentRequest, Monei, type PaymentMessageLanguage } from "@monei-js/node-sdk";
import { z } from "zod";
import type { Deadline } from "../deadline.ts";
import { MoneiAuthError, readMoneiHttpStatus } from "./errors.ts";
import { buildMoneiUserAgent } from "./userAgent.ts";

const allowedMethods = z.object({ accountId: z.string().min(1), livemode: z.boolean() });

async function callMonei<T>(request: () => Promise<T>): Promise<T> {
  try {
    return await request();
  } catch (error) {
    const status = readMoneiHttpStatus(error);
    if (status === 401 || status === 403) throw new MoneiAuthError(status, error);
    throw error;
  }
}

// One client per request, so its calls share the request's deadline.
export function createMoneiClient(key: string, deadline: Deadline) {
  const monei = new Monei(key, { userAgent: buildMoneiUserAgent(), maxRedirects: 0 });
  const transforms = monei.client.defaults.transformResponse ?? [];
  monei.client.defaults.transformResponse = [
    ...[transforms].flat(),
    (body: unknown, _headers, status) => {
      if (!status || status < 400) return body;
      // The SDK builds ApiException from the body alone, so the HTTP status goes there. A body that is not
      // a JSON object has nothing for us, and its text must not reach a log or a page.
      const fields = body && typeof body === "object" && !Array.isArray(body) ? body : {};
      return { ...fields, statusCode: status };
    },
  ];
  monei.client.interceptors.request.use((request) => {
    request.signal = deadline.createSignal();
    return request;
  });

  return {
    createPayment: (request: CreatePaymentRequest) => callMonei(() => monei.payments.create(request)),
    getPayment: (paymentId: string) => callMonei(() => monei.payments.get(paymentId)),
    // A 4xx means MONEI would not cancel it now (the booker is confirming, or it is already final).
    // A 429 says nothing about the payment, so it throws like a 5xx.
    async cancelPayment(paymentId: string): Promise<"canceled" | "refused"> {
      try {
        await callMonei(() => monei.payments.cancel(paymentId));
        return "canceled";
      } catch (error) {
        const status = error instanceof MoneiAuthError ? undefined : readMoneiHttpStatus(error);
        if (status !== undefined && status >= 400 && status < 500 && status !== 429) return "refused";
        throw error;
      }
    },
    /** `amount` is in minor units. MONEI refuses more than what is left of the payment. */
    refundPayment: (paymentId: string, amount: number) =>
      callMonei(() => monei.payments.refund(paymentId, { amount, refundReason: "requested_by_customer" })),
    /** MONEI mails its payment page to the booker. */
    async sendPaymentLink(paymentId: string, link: { customerEmail: string; language: PaymentMessageLanguage }) {
      await callMonei(() => monei.payments.sendLink(paymentId, { ...link, channel: "EMAIL" }));
    },
    getAllowed: async () =>
      allowedMethods.parse(await callMonei(() => monei.paymentMethods.getAllowed())),
  };
}

export type MoneiClient = ReturnType<typeof createMoneiClient>;
