import nock from "nock";
import { moneiApi } from "./apiServer.ts";
import { type Answer, createSteps } from "./steps.ts";

type StoredPayment = {
  id: string;
  accountId: string;
  livemode: boolean;
  status: string;
  amount: number;
  currency: string;
  orderId: string;
  /** Unix seconds. */
  expireAt?: number;
  refundedAmount?: number;
  nextAction?: { type: string; redirectUrl?: string };
};
type Step = "create" | "read" | "cancel" | "refund" | "link";

const paidStatuses = ["SUCCEEDED", "PARTIALLY_REFUNDED", "PAID_OUT"];

/**
 * MONEI's payment endpoints with stored payments, by API key: an order can be paid once, only an unpaid
 * payment that did not expire can be cancelled or mailed, and a refund takes at most what is left.
 */
export function mockMonei() {
  const accounts = new Map<string, { accountId: string; livemode: boolean }>();
  const payments = new Map<string, StoredPayment>();
  const steps = createSteps<Step>();
  let paymentCount = 0;
  /** The status of a new payment: MONEI can answer FAILED, as with no provider for the method. */
  const settings = { createdStatus: "PENDING" };

  function fail(answered: Answer): nock.ReplyFnResult {
    if (answered === "no answer") throw new Error("socket hang up");
    return [answered, { status: "ERROR", statusCode: answered, message: "The request was refused", requestId: "fixture" }];
  }

  function expire(payment: StoredPayment) {
    if (payment.status === "PENDING" && payment.expireAt !== undefined && Date.now() > payment.expireAt * 1000) {
      payment.status = "EXPIRED";
    }
  }

  function answer(step: Step, act: (payment: StoredPayment, body: { amount?: number }) => number | void) {
    return async (request: Request): Promise<nock.ReplyFnResult> => {
      const [, id = ""] = /\/v1\/payments\/([^/?]+)/.exec(request.url) ?? [];
      const text = request.method === "POST" ? await request.clone().text() : "";
      const body = (text ? JSON.parse(text) : {}) as { amount?: number };
      return steps.run(step, { id, body }, fail, () => {
        const payment = payments.get(id);
        const account = accounts.get(request.headers.get("authorization") ?? "");
        if (!payment || payment.accountId !== account?.accountId) return fail(404);
        expire(payment);
        const refused = act(payment, body);
        return typeof refused === "number" ? fail(refused) : [200, payment];
      });
    };
  }

  nock(moneiApi)
    .persist()
    .post("/v1/payments")
    .reply(async (request: Request) => {
      const body = (await request.clone().json()) as Pick<StoredPayment, "amount" | "currency" | "orderId" | "expireAt">;
      paymentCount += 1;
      const id = `pay-${paymentCount}`;
      return steps.run("create", { id, body }, fail, () => {
        const account = accounts.get(request.headers.get("authorization") ?? "");
        if (!account) return fail(401);
        const { amount, currency, orderId, expireAt } = body;
        const isOrderPaid = [...payments.values()].some(
          (other) => other.accountId === account.accountId && other.orderId === orderId && paidStatuses.includes(other.status),
        );
        if (isOrderPaid) return fail(400);
        const payment: StoredPayment = {
          id,
          ...account,
          status: settings.createdStatus,
          amount,
          currency,
          orderId,
          expireAt,
          nextAction: { type: "CONFIRM", redirectUrl: `https://secure.monei.com/payments/${id}` },
        };
        payments.set(id, payment);
        return [200, payment];
      });
    })
    .get(/^\/v1\/payments\/[^/]+$/)
    .reply(answer("read", () => undefined))
    .post(/^\/v1\/payments\/[^/]+\/cancel$/)
    .reply(
      answer("cancel", (payment) => {
        if (payment.status !== "PENDING" && payment.status !== "CANCELED") return 400;
        payment.status = "CANCELED";
      }),
    )
    .post(/^\/v1\/payments\/[^/]+\/refund$/)
    .reply(
      answer("refund", (payment, { amount = payment.amount }) => {
        const refunded = (payment.refundedAmount ?? 0) + amount;
        if (!paidStatuses.includes(payment.status) || refunded > payment.amount) return 400;
        payment.refundedAmount = refunded;
        payment.status = refunded === payment.amount ? "REFUNDED" : "PARTIALLY_REFUNDED";
      }),
    )
    .post(/^\/v1\/payments\/[^/]+\/link$/)
    .reply(answer("link", (payment) => (payment.status === "PENDING" ? undefined : 400)));

  return {
    ...steps.controls,
    settings,
    addAccount: (key: string, account: { accountId: string; livemode: boolean }) => accounts.set(key, account),
    get(id: string) {
      const payment = payments.get(id);
      if (!payment) throw new Error(`Unknown payment ${id}`);
      return payment;
    },
    /** What the booker, their bank or the merchant did to the payment. */
    change(id: string, fields: Partial<StoredPayment>) {
      Object.assign(this.get(id), fields);
    },
  };
}
