import { expect, it } from "vitest";
import { useApiServer } from "./apiServer.ts";

const { call, patchConnection, seedConnection, buildCookie } = useApiServer();

// Every route that acts on a connection.
it.each([
  ["GET", "/api/connection"],
  ["DELETE", "/api/connection"],
  ["PUT", "/api/connection/key"],
  ["GET", "/api/event-types"],
  ["PUT", "/api/event-types/101"],
  ["DELETE", "/api/event-types/101"],
  ["GET", "/api/bookings"],
  ["POST", "/api/connect/start"],
])("answers 401 to %s %s without a session", async (method, path) => {
  const response = await call(method, path);

  expect(response.status).toBe(401);
});

it("answers 401 to GET /api/connection for a disconnected connection's cookie", async () => {
  const { connectionId } = await seedConnection();
  await patchConnection(connectionId, { disconnectedAt: 1_796_860_800_000 });

  const response = await call("GET", "/api/connection", { cookie: await buildCookie(connectionId) });

  expect(response.status).toBe(401);
});
