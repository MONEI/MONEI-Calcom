import nock from "nock";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Deadline } from "../../src/deadline.ts";
import { log } from "../../src/log.ts";
import { createMoneiClient } from "../../src/monei/client.ts";
import { describeMoneiRefusal, isMoneiFailure, MoneiAuthError } from "../../src/monei/errors.ts";

const api = "https://api.monei.com";
const key = "pk" + "_test_client_fixture";
const paymentId = "a1b2c3d4e5f60718293a4b5c6d7e8f90";
const requestId = "1d1c5c4e-7a3a-4a8e-9f0e-2b9d4a3c5e61";

function readLoggedError(error: unknown): unknown {
  const write = vi.spyOn(console, "error").mockImplementation(() => undefined);
  log("error", "test_failed", {}, error);
  const [line] = write.mock.calls.at(-1) ?? [];
  write.mockRestore();
  return (JSON.parse(String(line)) as { error: unknown }).error;
}

beforeEach(() => nock.disableNetConnect());
afterEach(() => {
  nock.cleanAll();
  nock.enableNetConnect();
});

it("identifies the connector to MONEI", async () => {
  // The version comes from package.json, which each release bumps.
  const userAgent = /^MONEI\/Calcom\/\d+\.\d+\.\d+ \(Node v\d+\.\d+\.\d+\)$/;
  const mock = nock(api, { reqheaders: { "user-agent": userAgent } })
    .get("/v1/allowed-payment-methods")
    .reply(200, { accountId: "acct", livemode: false, paymentMethods: ["card"] });

  await expect(createMoneiClient(key, new Deadline(15_000)).getAllowed()).resolves.toEqual({ accountId: "acct", livemode: false });
  expect(mock.isDone()).toBe(true);
});

it("keeps a create 400's status and message for the log", async () => {
  nock(api).post("/v1/payments").reply(400, {
    status: "ERROR",
    statusCode: 400,
    message: 'The order "testBookingUid1" has already been paid',
    requestId,
    requestTime: "2026-12-10T12:00:00.000Z",
  });

  const error = await createMoneiClient(key, new Deadline(15_000))
    .createPayment({ amount: 5000, currency: "EUR", orderId: "testBookingUid1" })
    .catch((caught: unknown) => caught);

  expect(readLoggedError(error)).toEqual({
    name: "ApiException",
    status: "ERROR",
    statusCode: 400,
    requestId,
    message: 'The order "testBookingUid1" has already been paid',
  });
});

it("returns a cancel 400 as refused, so the caller can read the payment again", async () => {
  nock(api)
    .post(`/v1/payments/${paymentId}/cancel`)
    .reply(400, { status: "ERROR", statusCode: 400, message: "The payment cannot be canceled", requestId });

  await expect(createMoneiClient(key, new Deadline(15_000)).cancelPayment(paymentId)).resolves.toBe("refused");
});

// A 5xx says nothing about the payment; reading it as refused would leave a stale payment open.
it("throws on a cancel 500 instead of reporting it refused", async () => {
  nock(api).post(`/v1/payments/${paymentId}/cancel`).reply(500, { message: "Internal server error" });

  await expect(createMoneiClient(key, new Deadline(15_000)).cancelPayment(paymentId)).rejects.toMatchObject({ statusCode: 500 });
});

it("returns a successful cancel as canceled", async () => {
  nock(api).post(`/v1/payments/${paymentId}/cancel`).reply(200, { id: paymentId, status: "CANCELED" });

  await expect(createMoneiClient(key, new Deadline(15_000)).cancelPayment(paymentId)).resolves.toBe("canceled");
});

// A 401 body without MONEI's statusCode field: the status must come from the HTTP response.
it("turns a 401 into MoneiAuthError, also on cancel", async () => {
  nock(api).get(`/v1/payments/${paymentId}`).reply(401, { message: "Unauthorized" });
  nock(api).post(`/v1/payments/${paymentId}/cancel`).reply(401, { message: "Unauthorized" });
  const client = createMoneiClient(key, new Deadline(15_000));

  await expect(client.getPayment(paymentId)).rejects.toMatchObject({
    name: "MoneiAuthError",
    statusCode: 401,
  });
  await expect(client.cancelPayment(paymentId)).rejects.toBeInstanceOf(MoneiAuthError);
});

it("turns a 403 with no body into MoneiAuthError without the request headers", async () => {
  nock(api).get("/v1/allowed-payment-methods").reply(403);

  const error = await createMoneiClient(key, new Deadline(15_000))
    .getAllowed()
    .catch((caught: unknown) => caught);

  expect(error).toBeInstanceOf(MoneiAuthError);
  expect(JSON.stringify(readLoggedError(error))).toBe('{"name":"MoneiAuthError","statusCode":403}');
  expect(JSON.stringify(error)).not.toContain(key);
});

// An outage would raise the alarm for each row, and a refused key would raise none.
it.each([
  [502, { name: "ApiException", statusCode: 502 }],
  [403, { name: "MoneiAuthError", statusCode: 403 }],
])("reads the status of a %i whose body is not JSON, and logs none of the body", async (status, logged) => {
  nock(api).get(`/v1/payments/${paymentId}`).reply(status, "<html>Fixture</html>", { "content-type": "text/html" });

  const error = await createMoneiClient(key, new Deadline(15_000))
    .getPayment(paymentId)
    .catch((caught: unknown) => caught);

  expect(isMoneiFailure(error)).toBe(true);
  expect(readLoggedError(error)).toEqual(logged);
});

// The settings page would say "MONEI says:" and then nothing.
it("describes a refusal whose body is not JSON", async () => {
  nock(api).post(`/v1/payments/${paymentId}/link`).reply(400, "Fixture");

  const error = await createMoneiClient(key, new Deadline(15_000))
    .sendPaymentLink(paymentId, { customerEmail: "ana@example.com", language: "es" })
    .catch((caught: unknown) => caught);

  expect(describeMoneiRefusal(error)).toBe("MONEI refused the request (400)");
});

it("sends no request once the request deadline is spent", async () => {
  const mock = nock(api).get(`/v1/payments/${paymentId}`).reply(200, { id: paymentId });

  await expect(createMoneiClient(key, new Deadline(0)).getPayment(paymentId)).rejects.toMatchObject({
    name: "CanceledError",
  });
  expect(mock.isDone()).toBe(false);
});
