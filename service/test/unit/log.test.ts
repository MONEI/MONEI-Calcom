import { AxiosError, AxiosHeaders } from "axios";
import { expect, it, vi } from "vitest";
import { CalcomError } from "../../src/calcom/errors.ts";
import { readRoutePattern } from "../../src/entries/router.ts";
import { log, logUnhandledRequest } from "../../src/log.ts";

function readLoggedError(error: unknown): unknown {
  const write = vi.spyOn(console, "error").mockImplementation(() => undefined);
  log("error", "test_failed", {}, error);
  const [line] = write.mock.calls.at(-1) ?? [];
  write.mockRestore();
  return (JSON.parse(String(line)) as { error: unknown }).error;
}

it("keeps an Axios timeout's Authorization header out of structured logs", () => {
  const key = "pk" + "_test_timeout_fixture";
  const error = new AxiosError("timeout of 8000ms exceeded", "ECONNABORTED", {
    headers: new AxiosHeaders({ Authorization: key }),
  });

  expect(JSON.stringify(readLoggedError(error))).toBe('{"name":"AxiosError","code":"ECONNABORTED"}');
});

// A client that drops the connection mid-response fails the Node entry's pipeline with this code.
it("logs a Node error by its code, without its message", () => {
  const error = Object.assign(new Error("Premature close"), { code: "ERR_STREAM_PREMATURE_CLOSE" });

  expect(JSON.stringify(readLoggedError(error))).toBe('{"name":"Error","code":"ERR_STREAM_PREMATURE_CLOSE"}');
});

it("drops an error code that is not a constant name", () => {
  const error = Object.assign(new Error("Refused"), { code: "pk" + "_test_echoed_value" });

  expect(JSON.stringify(readLoggedError(error))).toBe('{"name":"Error"}');
});

// The kind tells a revoked grant from an outage; without it the log shows a bare Error.
it("logs a Cal.com error by its status and kind", () => {
  expect(readLoggedError(new CalcomError({ status: 403, kind: "refused" }))).toEqual({
    name: "CalcomError",
    status: 403,
    kind: "refused",
  });
});

// The router and the log each name the routes: after a change of one, a lost payment raises no alarm.
it.each([
  ["/api/callbacks/monei/c1", "critical"],
  ["/api/webhooks/calcom/c1", "critical"],
  ["/api/pay/c1/return", "critical"],
  ["/api/pay/c1/retry", "critical"],
  ["/api/connection", "error"],
])("logs an unhandled failure of %s as %s", (path, level) => {
  const write = vi.spyOn(console, "error").mockImplementation(() => undefined);
  logUnhandledRequest({ method: "POST", route: readRoutePattern(path) }, new Error("Table unavailable"));
  const [line] = write.mock.calls.at(-1) ?? [];
  write.mockRestore();
  expect(JSON.parse(String(line))).toMatchObject({ level, event: "request_failed" });
});
