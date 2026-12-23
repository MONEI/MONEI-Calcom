import nock from "nock";
import { calcomApi, readCalcomFixture } from "./apiServer.ts";
import { createSteps, type Answer } from "./steps.ts";

type Status = "pending" | "accepted" | "rejected" | "cancelled" | "awaiting_host";
type StoredBooking = {
  uid: string;
  status: Status;
  start: string;
  createdAt: string;
  updatedAt: string | null;
  eventType: { id: number } | null;
  hosts: { id: number }[];
  [field: string]: unknown;
};
type Step = "read" | "list" | "confirm" | "decline";

/**
 * Cal.com's booking endpoints with stored bookings, from its spec and its public source: it confirms
 * only a waiting booking, refuses to decline an accepted one, and a decline of a cancelled booking
 * turns it into a rejected one.
 */
export function mockCalcomBookings() {
  const bookings = new Map<string, StoredBooking>();
  const steps = createSteps<Step>();
  const { body: template } = readCalcomFixture("booking");
  const settings = { pageSize: 100 };

  function fail(answered: Answer): nock.ReplyFnResult {
    if (answered === "no answer") throw new Error("socket hang up");
    return [answered, { status: "error", error: { code: "ERROR", message: "Fixture" } }];
  }

  function changeStatus(booking: StoredBooking, status: Status) {
    Object.assign(booking, { status, updatedAt: new Date().toISOString() });
    return booking;
  }

  function answer(step: Step, act: (booking: StoredBooking) => StoredBooking | number) {
    return async (request: Request): Promise<nock.ReplyFnResult> => {
      const [, uid = ""] = /\/v2\/bookings\/([^/?]+)/.exec(request.url) ?? [];
      const body = request.method === "POST" ? await request.clone().text() : "";
      return steps.run(step, { id: uid, body: body ? JSON.parse(body) : undefined }, fail, () => {
        const booking = bookings.get(uid);
        const result = booking ? act(booking) : 404;
        return typeof result === "number" ? fail(result) : [200, { status: "success", data: result }];
      });
    };
  }

  nock(calcomApi)
    .persist()
    .get(/^\/v2\/bookings\/[^/]+$/)
    .reply(answer("read", (booking) => booking))
    .post(/^\/v2\/bookings\/[^/]+\/confirm$/)
    .reply(answer("confirm", (booking) => (isWaiting(booking) ? changeStatus(booking, "accepted") : 400)))
    .post(/^\/v2\/bookings\/[^/]+\/decline$/)
    .reply(
      answer("decline", (booking) => {
        if (booking.status === "accepted") return 400;
        return booking.status === "rejected" ? booking : changeStatus(booking, "rejected");
      }),
    )
    .get("/v2/bookings")
    .query(true)
    .reply((request: Request) => {
      const query = new URL(request.url).searchParams;
      return steps.run("list", { id: query.get("cursor") ?? "", body: Object.fromEntries(query) }, fail, () => {
        const typeIds = (query.get("eventTypeIds") ?? "").split(",").map(Number);
        const after = Date.parse(query.get("afterCreatedAt") ?? "");
        const found = [...bookings.values()].filter(
          (booking) =>
            isWaiting(booking) && typeIds.includes(booking.eventType?.id ?? NaN) && Date.parse(booking.createdAt) >= after,
        );
        const start = Number(query.get("cursor") ?? 0);
        const end = start + settings.pageSize;
        const hasMore = end < found.length;
        const pagination = { hasMore, nextCursor: hasMore ? String(end) : null };
        return [200, { status: "success", data: found.slice(start, end), pagination }];
      });
    });

  function get(uid: string) {
    const booking = bookings.get(uid);
    if (!booking) throw new Error("Unknown booking");
    return booking;
  }

  return {
    ...steps.controls,
    settings,
    /** Adds a waiting booking of Ana (es, Madrid), made now for 2027-03-01 10:00 UTC. */
    add(uid: string, { hostId, eventTypeId, ...fields }: { hostId: number; eventTypeId: number; [field: string]: unknown }) {
      const booking: StoredBooking = {
        ...template.data,
        uid,
        title: "Consultation between Jane Doe and Ana",
        status: "pending",
        start: "2027-03-01T10:00:00.000Z",
        createdAt: new Date().toISOString(),
        updatedAt: null,
        eventType: { id: eventTypeId },
        hosts: [{ id: hostId }],
        attendees: [{ name: "Ana", email: "ana@example.com", timeZone: "Europe/Madrid", language: "es" }],
        rescheduledFromUid: undefined,
        ...fields,
      };
      bookings.set(uid, booking);
      return booking;
    },
    remove: (uid: string) => bookings.delete(uid),
    /** A change by the host or the booker in Cal.com. */
    setStatus(uid: string, status: Status, fields: Partial<StoredBooking> = {}) {
      Object.assign(changeStatus(get(uid), status), fields);
    },
    /**
     * As Cal.com did it on a real account: the old booking is cancelled, and both get a link to the other.
     * The new one waits for a confirmation when the booker moved it, and is accepted when the host did.
     * `toUid`: the booking that the old one names as its successor.
     */
    reschedule(
      uid: string,
      newUid: string,
      {
        by = "booker",
        toUid = newUid,
        ...fields
      }: { by?: "booker" | "host"; toUid?: string } & Partial<Pick<StoredBooking, "start" | "eventType" | "hosts">> = {},
    ) {
      const booking = get(uid);
      bookings.set(newUid, {
        ...booking,
        uid: newUid,
        status: by === "host" ? "accepted" : "pending",
        createdAt: new Date().toISOString(),
        updatedAt: null,
        rescheduledFromUid: uid,
        rescheduledToUid: undefined,
        ...fields,
      });
      Object.assign(changeStatus(booking, "cancelled"), { rescheduledToUid: toUid });
    },
  };
}

function isWaiting({ status }: StoredBooking) {
  return status === "pending" || status === "awaiting_host";
}
