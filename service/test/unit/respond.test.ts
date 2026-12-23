import { CanceledError } from "axios";
import { expect, it, vi } from "vitest";
import { CalcomError, type CalcomErrorKind } from "../../src/calcom/errors.ts";
import { failUpstream } from "../../src/http/respond.ts";

// The MONEI client aborts a call at the request deadline; that must read as an outage, not a 500.
it("answers 502 to a MONEI call cut by the deadline", async () => {
  vi.spyOn(console, "error").mockImplementation(() => undefined);

  const response = failUpstream("test_failed", {}, new CanceledError());

  expect(response.status).toBe(502);
  expect(await response.json()).toEqual({ error: "MONEI is not available right now. Try again later." });
});

// Only a dead grant asks the merchant to sign in again; an outage must read as one.
it.each<[CalcomErrorKind, number, string]>([
  ["retryable", 503, "Cal.com is not available right now. Try again later."],
  ["reconnect", 409, "Cal.com access has ended. Sign in with Cal.com again."],
  ["refused", 502, "Cal.com gave an unexpected answer. Try again later."],
])("answers a %s Cal.com error with %i", async (kind, status, error) => {
  vi.spyOn(console, "error").mockImplementation(() => undefined);

  const response = failUpstream("test_failed", {}, new CalcomError({ kind }));

  expect(response.status).toBe(status);
  expect(await response.json()).toEqual({ error });
});
