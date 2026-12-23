import { ApiException } from "@monei-js/node-sdk";
import { CalcomError } from "./calcom/errors.ts";
import { MoneiAuthError, readMoneiHttpStatus, readMoneiRequestId } from "./monei/errors.ts";

const safeNames = new Set([
  "AbortError",
  "AxiosError",
  "CanceledError",
  "RangeError",
  "SyntaxError",
  "TimeoutError",
  "TypeError",
  "ZodError",
]);
// Node and Axios error codes such as ERR_STREAM_PREMATURE_CLOSE: a constant, never request data.
const errorCodePattern = /^[A-Z][A-Z0-9_]*$/;

// The log's redaction rule: named fields only, never a body, a header or a key.
function sanitizeError(error: unknown) {
  if (error instanceof CalcomError) return { name: error.name, status: error.status, kind: error.kind };
  if (error instanceof MoneiAuthError) {
    return { name: error.name, statusCode: error.statusCode, requestId: error.requestId };
  }
  if (error instanceof ApiException) {
    const statusCode = readMoneiHttpStatus(error);
    return {
      name: "ApiException",
      status: error.status === "ERROR" ? error.status : undefined,
      statusCode,
      requestId: readMoneiRequestId(error),
      // MONEI 400 messages name the refused rule and field ("The order \"<id>\" has already been paid",
      // "Invalid email address at \"customer.email\""), never the submitted value. Others may echo input.
      message: statusCode === 400 ? error.message : undefined,
    };
  }

  const code = error instanceof Error && "code" in error ? error.code : undefined;
  return {
    name: error instanceof Error && safeNames.has(error.name) ? error.name : "Error",
    status: readMoneiHttpStatus(error),
    code: typeof code === "string" && errorCodePattern.test(code) ? code : undefined,
  };
}

export function log(
  level: "warning" | "error" | "critical",
  event: string,
  ids: Record<string, string | undefined>,
  error?: unknown,
) {
  const entry = JSON.stringify({
    level,
    event,
    ...ids,
    error: error === undefined ? undefined : sanitizeError(error),
  });
  console.error(entry);
}

const moneyRoutes = new Set([
  "/api/callbacks/monei/:connectionId",
  "/api/webhooks/calcom/:connectionId",
  "/api/pay/:connectionId/return",
  "/api/pay/:connectionId/retry",
]);

/** `route` is the matched route pattern; undefined for the config UI and unknown paths. */
export function logUnhandledRequest({ method, route }: { method?: string; route?: string }, error: unknown) {
  const level = route && moneyRoutes.has(route) ? "critical" : "error";
  log(level, "request_failed", { method, route }, error);
}
