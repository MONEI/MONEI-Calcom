import nock from "nock";
import { expect, it, vi } from "vitest";
import { mockAllowed, moneiApi, useApiServer } from "./apiServer.ts";

const { call, seedSignIn, seedConnection, buildCookie, connections } = useApiServer();

it("keeps the MONEI key and its ciphertext out of the view", async () => {
  const { connectionId, moneiAccountId } = await seedConnection({ moneiKey: "pk_test_view_leak_check" });
  mockAllowed(moneiAccountId);

  const response = await call("GET", "/api/connection", { cookie: await buildCookie(connectionId) });

  expect(response.status).toBe(200);
  const text = await response.text();
  expect(JSON.parse(text)).toEqual({
    connectionId,
    calcomEmail: "host@example.com",
    status: "active",
    moneiAccountId,
    mode: "test",
    moneiKey: "ok",
  });
  expect(text).not.toContain("pk_test_view_leak_check");
  expect(text).not.toContain((await connections.get(connectionId))?.moneiKey);
});

it("warns when MONEI refuses the stored key", async () => {
  const { connectionId } = await seedConnection();
  nock(moneiApi)
    .get("/v1/allowed-payment-methods")
    .reply(401, { status: "ERROR", statusCode: 401, message: "Unauthorized" });

  const response = await call("GET", "/api/connection", { cookie: await buildCookie(connectionId) });

  expect(await response.json()).toMatchObject({ moneiKey: "refused" });
});

// Shown as refused, an outage would make the merchant replace a good key.
it("opens and calls the key unknown while MONEI is down", async () => {
  const { connectionId } = await seedConnection();
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  nock(moneiApi).get("/v1/allowed-payment-methods").reply(500, { message: "Internal server error" });

  const response = await call("GET", "/api/connection", { cookie: await buildCookie(connectionId) });

  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ moneiKey: "unknown" });
});

// A new sign-in has no MONEI key yet: the settings page must open, or no key can be added.
it("answers a connection that has no MONEI key", async () => {
  const { connectionId } = await seedSignIn();

  const response = await call("GET", "/api/connection", { cookie: await buildCookie(connectionId) });

  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({
    connectionId,
    calcomEmail: "host@example.com",
    status: "active",
    moneiKey: "missing",
  });
});
