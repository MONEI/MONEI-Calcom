import type { BookingState } from "../src/bookings/states.ts";
import type { EventTypeStatus } from "../src/eventTypes/options.ts";

export type Mode = "test" | "live";

export type ConnectionView = {
  connectionId: string;
  calcomEmail: string;
  status: "active" | "needs_reconnect";
  moneiAccountId?: string;
  mode?: Mode;
  moneiKey: "missing" | "ok" | "refused" | "unknown";
};

export type EventTypeSettings = {
  /** Hundredths. */
  amount: number;
  currency: string;
  paymentMethods: string[];
  /** Null: a cancel is never refunded. 0: until the start. */
  refundHoursBefore: number | null;
};

export type EventTypeView = {
  id: number;
  title: string;
  /** Why it cannot take payments. */
  unavailable?: string;
  payments?: EventTypeSettings & {
    status: EventTypeStatus;
    reason?: string;
  };
};

/** Without an "ok", only the event types with payments are listed. */
export type EventTypeList = { calcom: "ok" | "needs_reconnect" | "unavailable"; eventTypes: EventTypeView[] };

export type BookingView = {
  uid: string;
  title: string;
  /** All times are epoch ms. Absent for a moment after a reschedule. */
  start?: number;
  amount: number;
  currency: string;
  state: Exclude<BookingState, "moved">;
  deadlineAt: number;
  linkSentAt?: number;
  linkError?: string;
  payUrl?: string;
  isRefunding: boolean;
  /** MONEI payment ids. */
  failedRefunds: string[];
};

export type DisconnectResult = { unfinished: string[]; needsReconnect: boolean };

const failedText = "Something went wrong. Try again.";

/** Its message is for the merchant. */
export class ApiError extends Error {
  readonly status?: number;

  constructor(message: string, status?: number) {
    super(message);
    this.status = status;
  }
}

export const signInUrl = "/api/oauth/calcom/start";

async function request(path: string, { method = "GET", body }: { method?: string; body?: unknown } = {}) {
  let response: Response;
  try {
    response = await fetch(`/api/${path}`, {
      method,
      headers: body === undefined ? undefined : { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch {
    throw new ApiError("We could not reach the server. Check your internet connection and try again.");
  }
  if (!response.ok) {
    const result = (await response.json().catch(() => undefined)) as { error?: string } | undefined;
    throw new ApiError(result?.error ?? failedText, response.status);
  }
  return response;
}

async function read<T>(path: string, options?: { method: string; body?: unknown }): Promise<T> {
  const response = await request(path, options);
  try {
    return (await response.json()) as T;
  } catch {
    throw new ApiError(failedText);
  }
}

async function disconnect(): Promise<DisconnectResult | undefined> {
  try {
    return await read<DisconnectResult>("connection", { method: "DELETE" });
  } catch (error) {
    if (hasSessionEnded(error)) throw error;
    const isDisconnected = await request("connection").then(() => false, hasSessionEnded);
    if (isDisconnected) return undefined;
    throw error;
  }
}

export function hasSessionEnded(error: unknown) {
  return error instanceof ApiError && error.status === 401;
}

export function readMessage(error: unknown) {
  return error instanceof ApiError ? error.message : failedText;
}

export const api = {
  getConnection: () => read<ConnectionView>("connection"),
  listEventTypes: () => read<EventTypeList>("event-types"),
  listBookings: async () => (await read<{ bookings: BookingView[] }>("bookings")).bookings,
  /** Turns payments on, or changes the settings of an event type that is on. */
  enableEventType: (id: number, settings: EventTypeSettings) =>
    request(`event-types/${id}`, { method: "PUT", body: settings }),
  disableEventType: (id: number) => request(`event-types/${id}`, { method: "DELETE" }),
  saveMoneiKey: (moneiKey: string) => request("connection/key", { method: "PUT", body: { moneiKey } }),
  /** The MONEI page to open. It sends the browser back to our callback page. */
  startConnect: async (mode: Mode) =>
    (await read<{ url: string }>("connect/start", { method: "POST", body: { mode } })).url,
  signOut: () => request("session", { method: "DELETE" }),
  /** Undefined: disconnected, but the answer got lost. */
  disconnect,
};
