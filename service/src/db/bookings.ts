import {
  $add,
  $get,
  boolean,
  Entity,
  GetItemCommand,
  item,
  list,
  number,
  PutTransaction,
  QueryCommand,
  string,
  UpdateItemCommand,
  UpdateTransaction,
} from "dynamodb-toolbox";
import { z } from "zod";
import { type BookingState, bookingStates, endedStates } from "../bookings/states.ts";
import { writeIfConditionHolds } from "./conflicts.ts";
import { type Connections, getConnectionPartition, rowPrefixes, type RowWrite } from "./connections.ts";
import { buildDueKeys, buildRowChanges, buildRowKeys, type NextWork, type Tries, workAttributes } from "./due.ts";
import type { AppTable } from "./table.ts";

/** A Cal.com booking uid, as routes and webhook bodies accept it. */
export const bookingUidSchema = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);

/** What a booker was asked to pay and under which terms: later edits of the event type change none of it. */
export type BookingFields = {
  /** The uid of the first booking of a reschedule chain. */
  chainId: string;
  eventTypeId: number;
  /** All times are epoch milliseconds. */
  start: number;
  title: string;
  /** Minor units. */
  amount: number;
  currency: string;
  paymentMethods: string[];
  /** Absent: a cancel is never refunded. 0 means until `start`. */
  refundHoursBefore?: number;
  refundCutoffAt?: number;
  deadlineAt: number;
};

/** What a lock holder changes on a row. A field that is present and undefined is removed. */
export type BookingChanges = Partial<Tries> & {
  state?: BookingState;
  /** When the row got its state. */
  stateAt?: number;
  linkSentAt?: number;
  linkError?: string;
  webhookAt?: undefined;
  unseenCancelAt?: number;
  /** Another payment of the chain becomes the current one. */
  paymentId?: string;
  movedTo?: string;
  isConfirmOwed?: undefined;
  start?: number;
  deadlineAt?: number;
  refundCutoffAt?: number;
};

/** What a payment changes on the row of its booking when it becomes the current one, or when its link was sent. */
export function computePaymentChanges(
  row: { paymentId?: string; paymentCount?: number; linkSentAt?: number },
  { paymentId, linkSentAt = row.linkSentAt }: { paymentId: string; linkSentAt?: number },
) {
  const { paymentCount = 0 } = row;
  // The same payment comes again when only its link was sent.
  return {
    paymentId,
    paymentCount: paymentId === row.paymentId ? paymentCount : paymentCount + 1,
    linkSentAt,
    linkError: undefined,
  };
}

/** What a move leaves behind: it is about the old booking. `buildPut` gives the new row its keys and counters. */
const notMoved = {
  cancelledAt: undefined,
  webhookAt: undefined,
  unseenCancelAt: undefined,
  missing: undefined,
  linkError: undefined,
  movedTo: undefined,
  failingSince: undefined,
  alerts: undefined,
  checkPK: undefined,
  checkSK: undefined,
} satisfies { [field in keyof BookingChanges | "cancelledAt" | "checkPK" | "checkSK"]?: undefined };

function getBookingKey(connectionId: string, uid: string) {
  return { PK: getConnectionPartition(connectionId), SK: `${rowPrefixes.booking}${uid}` };
}

/** The Cal.com bookings we handle, by uid. */
export function createBookings(table: AppTable, connections: Connections) {
  const entity = new Entity({
    name: "Booking",
    table,
    timestamps: false,
    schema: item({
      PK: string().key(),
      SK: string().key(),
      chainId: string(),
      eventTypeId: number(),
      start: number(),
      title: string(),
      amount: number(),
      currency: string(),
      paymentMethods: list(string()),
      refundHoursBefore: number().optional(),
      refundCutoffAt: number().optional(),
      deadlineAt: number(),
      state: string().enum(...bookingStates),
      stateAt: number(),
      /** The chain's current MONEI payment. */
      paymentId: string().optional(),
      /** How many payments the chain made. */
      paymentCount: number().optional(),
      linkSentAt: number().optional(),
      linkError: string().optional(),
      /**
       * The uid of the booking that came after this one. The chain went there when the state is
       * `moved`. On `cancelled_kept` it did not: that booking has a chain and a payment of its own, or is not ours.
       */
      movedTo: string().optional(),
      /** On a `confirmed` row that a move made: no read showed the new booking as accepted yet. */
      isConfirmOwed: boolean().optional(),
      cancelledAt: number().optional(),
      /** When the first cancel webhook arrived. Absent after a read that shows no cancel. */
      webhookAt: number().optional(),
      /** The `webhookAt` of before that read. It counts only for a cancel that Cal.com shows. See `findUnseenCancel`. */
      unseenCancelAt: number().optional(),
      /** Goes up with each unlocked mark; a lock holder writes only over the value it read. */
      markSeq: number(),
      createdAt: number(),
      ...workAttributes,
    }),
  });

  async function get(connectionId: string, uid: string) {
    const { Item } = await entity
      .build(GetItemCommand)
      .key(getBookingKey(connectionId, uid))
      .options({ consistent: true })
      .send();
    return Item && { ...Item, connectionId, uid };
  }

  type StoredBooking = NonNullable<Awaited<ReturnType<typeof get>>>;

  /** A new row, due now. It fails when the uid has one. */
  function buildPut(
    connectionId: string,
    uid: string,
    fields: BookingFields & {
      state: BookingState;
      isConfirmOwed?: boolean;
      paymentId?: string;
      paymentCount?: number;
      linkSentAt?: number;
    },
  ): RowWrite {
    const key = getBookingKey(connectionId, uid);
    const now = Date.now();
    return entity
      .build(PutTransaction)
      .item({
        ...fields,
        ...key,
        stateAt: now,
        markSeq: 0,
        attempts: 0,
        createdAt: now,
        ...buildDueKeys(connectionId, key.SK, now),
      })
      .options({ condition: { attr: "PK", exists: false } });
  }

  function buildCreate(connectionId: string, uid: string, fields: BookingFields) {
    return buildPut(connectionId, uid, { ...fields, state: "pending" });
  }

  function buildSave(row: StoredBooking, changes: BookingChanges, next: NextWork): RowWrite {
    const { connectionId, uid, state, markSeq, paymentId, missing } = row;
    const key = getBookingKey(connectionId, uid);
    return entity
      .build(UpdateTransaction)
      .item({ ...key, ...buildRowChanges({ missing, ...changes }), ...buildRowKeys(connectionId, key.SK, next) })
      .options({
        condition: {
          and: [
            { attr: "state", eq: state },
            { attr: "markSeq", eq: markSeq },
            paymentId === undefined ? { attr: "paymentId", exists: false } : { attr: "paymentId", eq: paymentId },
          ],
        },
      });
  }

  return {
    get,
    /** Every row, also the ended and the moved ones. */
    async list(connectionId: string) {
      const { Items = [] } = await table
        .build(QueryCommand)
        .entities(entity)
        .query({ partition: getConnectionPartition(connectionId), range: { beginsWith: rowPrefixes.booking } })
        .options({ consistent: true, maxPages: Infinity })
        .send();
      return Items.map((row) => ({ ...row, connectionId, uid: row.SK.slice(rowPrefixes.booking.length) }));
    },
    /** The row of a booking whose chain can have moved on since: the one that the chain is at now. */
    async findLive(connectionId: string, uid: string) {
      let row = await get(connectionId, uid);
      while (row?.state === "moved" && row.movedTo !== undefined) row = await get(connectionId, row.movedTo);
      return row;
    },
    /** A `pending` row, due now, for `connections.commitWork`. It fails when the uid has a row. */
    buildCreate,
    /** Creates a `pending` row, due now. "unchanged" when the uid has a row. */
    async create(connectionId: string, uid: string, fields: BookingFields) {
      return commitOne(connectionId, buildCreate(connectionId, uid, fields));
    },
    /**
     * Makes the row due now, without its chain lock. `webhookAt` is the arrival of a cancel or reject
     * webhook; the first one stays. "unchanged" when there is no row or nothing is left to do for it.
     */
    async markDue(connectionId: string, uid: string, { webhookAt }: { webhookAt?: number } = {}) {
      const key = getBookingKey(connectionId, uid);
      return commitOne(
        connectionId,
        entity
          .build(UpdateTransaction)
          .item({
            ...key,
            markSeq: $add(1),
            webhookAt: webhookAt === undefined ? undefined : $get("webhookAt", webhookAt),
            ...buildDueKeys(connectionId, key.SK, Date.now()),
          })
          .options({
            condition: {
              and: [
                { attr: "PK", exists: true },
                { not: { attr: "state", in: [...endedStates, "moved"] } },
              ],
            },
          }),
      );
    },
    /** Keeps the first cancel time that a read showed: Cal.com can move its own later. */
    async saveCancelTime({ connectionId, uid }: { connectionId: string; uid: string }, cancelledAt: number) {
      await writeIfConditionHolds(() =>
        entity
          .build(UpdateItemCommand)
          .item({ ...getBookingKey(connectionId, uid), cancelledAt: $get("cancelledAt", cancelledAt) })
          .options({ condition: { attr: "PK", exists: true } })
          .send(),
      );
    },
    /**
     * A change of a row by the holder of its chain lock, for `connections.commitWork`. It fails when a
     * mark came in, or another worker moved the row on, since `row` was read. `next` replaces both
     * index keys: without it the row has no work left.
     */
    buildSave,
    /**
     * Moves the chain of `row` to the booking `uid`: its new row has `state`, the `terms` that follow from its
     * start, and every other field of the old one but the `notMoved` ones. It fails as `buildSave` does, and
     * when `uid` has a row.
     */
    buildMove(
      row: StoredBooking,
      uid: string,
      { state, terms }: { state: BookingState; terms: Pick<BookingFields, "start" | "deadlineAt" | "refundCutoffAt"> },
    ): RowWrite[] {
      return [
        buildSave(row, { state: "moved", stateAt: Date.now(), movedTo: uid }, {}),
        buildPut(row.connectionId, uid, {
          ...row,
          ...notMoved,
          ...terms,
          state,
          isConfirmOwed: state === "confirmed" || undefined,
        }),
      ];
    },
    /**
     * Makes a new MONEI payment the current one and counts it. It fails when another worker was faster. A mark does
     * not stop it, and it keeps the row's due time, so the mark is still read.
     */
    buildPaymentChange(row: StoredBooking, payment: { paymentId: string; linkSentAt?: number }): RowWrite {
      const { connectionId, uid, paymentId: previousId } = row;
      return entity
        .build(UpdateTransaction)
        .item({
          ...getBookingKey(connectionId, uid),
          ...buildRowChanges({ missing: row.missing, ...computePaymentChanges(row, payment) }),
        })
        .options({
          condition: {
            and: [
              { attr: "state", eq: "pending" },
              previousId === undefined ? { attr: "paymentId", exists: false } : { attr: "paymentId", eq: previousId },
            ],
          },
        });
    },
  };

  async function commitOne(connectionId: string, row: RowWrite) {
    return (await connections.commitWork(connectionId, [row])) === "written" ? "written" : "unchanged";
  }
}

export type BookingRow = NonNullable<Awaited<ReturnType<ReturnType<typeof createBookings>["get"]>>>;
