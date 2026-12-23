import { expect, it } from "vitest";
import { publicBaseUrl, useApiServer } from "./apiServer.ts";

const { ctx, call, connections, seedConnection, buildCookie } = useApiServer();

// The merchant is signed in and the key is a good one: only the guard stops the request.
it.each([
  ["another site", "https://evil.test"],
  ["a sibling host that starts with ours", `${publicBaseUrl}.evil.test`],
  ["no Origin", undefined],
  ["a null Origin", "null"],
])("refuses PUT /api/connection/key from %s and keeps the key", async (_case, origin) => {
  const { connectionId } = await seedConnection();
  const before = await connections.get(connectionId);

  const response = await call("PUT", "/api/connection/key", {
    origin,
    cookie: await buildCookie(connectionId),
    body: { moneiKey: "pk_test_of_an_attacker" },
  });

  expect(response.status).toBe(403);
  expect(await connections.get(connectionId)).toEqual(before);
});

// Another site turns payments off, disconnects the merchant or signs them out.
it.each([
  ["PUT", "/api/event-types/101"],
  ["DELETE", "/api/event-types/101"],
  ["DELETE", "/api/connection"],
  ["DELETE", "/api/session"],
])("refuses %s %s from another site and changes nothing", async (method, path) => {
  const { connectionId } = await seedConnection();
  const target = { connectionId, eventTypeId: 101 };
  await ctx.eventTypes.save(target, undefined, {
    title: "Consultation",
    amount: 5000,
    currency: "EUR",
    paymentMethods: ["card"],
    enabledAt: 1,
    status: "stopped",
    attempts: 0,
  });
  const before = await connections.get(connectionId);

  const response = await call(method, path, { origin: "https://evil.test", cookie: await buildCookie(connectionId) });

  expect(response.status).toBe(403);
  expect(response.headers.get("set-cookie")).toBeNull();
  expect(await connections.get(connectionId)).toEqual(before);
  expect(await ctx.eventTypes.get(connectionId, 101)).toBeDefined();
});

// On a shared computer the next person has the session for 12 hours. An expired one must end too.
it("signs out, also without a session", async () => {
  const response = await call("DELETE", "/api/session");

  expect(response.status).toBe(204);
  expect(response.headers.get("set-cookie")).toBe(
    "__Host-calcom-session=; Max-Age=0; Path=/; HttpOnly; Secure; SameSite=Strict",
  );
});
