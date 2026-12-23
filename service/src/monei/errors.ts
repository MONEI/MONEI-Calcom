import { ApiException } from "@monei-js/node-sdk";
import { z } from "zod";

const httpStatus = z.int().min(100).max(599);
const responseStatus = z.object({ response: z.object({ status: httpStatus }) });
const requestId = z.uuid();

// Holds only the status and request id: an axios error of a 401 with no body carries the request headers.
export class MoneiAuthError extends Error {
  override name = "MoneiAuthError";
  readonly statusCode: 401 | 403;
  readonly requestId?: string;

  constructor(statusCode: 401 | 403, cause: unknown) {
    super(`MONEI refused the API key (${statusCode})`);
    this.statusCode = statusCode;
    this.requestId = cause instanceof ApiException ? readMoneiRequestId(cause) : undefined;
  }
}

/** MONEI's request id, only when it has the expected form. */
export function readMoneiRequestId(error: ApiException) {
  return requestId.safeParse(error.requestId).data;
}

export function readMoneiHttpStatus(error: unknown) {
  if (error instanceof MoneiAuthError) return error.statusCode;
  return error instanceof ApiException
    ? httpStatus.safeParse(error.statusCode).data
    : responseStatus.safeParse(error).data?.response.status;
}

/** Whether MONEI refused the call or did not answer: a failure outside of our code. */
export function isMoneiFailure(error: unknown) {
  // Without a status it is a network failure, which axios names after its cause, or a deadline abort.
  return readMoneiHttpStatus(error) !== undefined || (error instanceof Error && "isAxiosError" in error);
}

const notFinal = new Set([401, 403, 408, 409, 429]);

/** Whether MONEI will refuse the same call again: a 4xx that is not about the key, the load or the moment. */
export function isMoneiRefusal(error: unknown) {
  const status = readMoneiHttpStatus(error);
  return status !== undefined && status >= 400 && status < 500 && !notFinal.has(status);
}

/** Why MONEI refused a call, for the merchant. Its 400 messages name a rule and a field, never a value. */
export function describeMoneiRefusal(error: unknown) {
  const status = readMoneiHttpStatus(error);
  const message = status === 400 && error instanceof ApiException ? error.message : "";
  return message || `MONEI refused the request (${status})`;
}
