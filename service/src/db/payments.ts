import {
  $add,
  Entity,
  GetItemCommand,
  item,
  number,
  PutTransaction,
  QueryCommand,
  string,
  UpdateTransaction,
} from "dynamodb-toolbox";
import { z } from "zod";
import {
  type Connections,
  getConnectionPartition,
  type Mode,
  modes,
  rowPrefixes,
  type RowWrite,
} from "./connections.ts";
import { buildCheckKeys, buildDueKeys, buildRowChanges, buildRowKeys, type NextWork, noTries, type Tries, workAttributes } from "./due.ts";
import type { AppTable } from "./table.ts";

/** A MONEI payment id, as routes and callback bodies accept it. */
export const paymentIdSchema = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);

// A payment that ended unpaid can still succeed, and its callback can get lost.
export const LAST_READ_MS = 60 * 60_000;

const refundStates = ["refunding", "refunded", "refund_failed"] as const;

export type PaymentFields = {
  /** The Cal.com booking the payment is for now, and the first booking of its reschedule chain. */
  uid: string;
  chainId: string;
  /** The MONEI account and mode that made the payment. */
  moneiAccountId: string;
  mode: Mode;
};

/** What a lock holder changes on a row. */
export type PaymentChanges = Partial<Tries> & {
  refund?: (typeof refundStates)[number];
  refusals?: number;
  keyRefusals?: number;
};

function getPaymentKey(connectionId: string, paymentId: string) {
  return { PK: getConnectionPartition(connectionId), SK: `${rowPrefixes.payment}${paymentId}` };
}

/** A row here proves that this connection made the MONEI payment. */
export function createPayments(table: AppTable, connections: Connections) {
  const entity = new Entity({
    name: "Payment",
    table,
    timestamps: false,
    schema: item({
      PK: string().key(),
      SK: string().key(),
      uid: string(),
      chainId: string(),
      moneiAccountId: string(),
      mode: string().enum(...modes),
      /** Absent until the payment is owed back. */
      refund: string()
        .enum(...refundStates)
        .optional(),
      /** How many times in a row MONEI refused the refund. Any other failure starts the count again. */
      refusals: number().optional(),
      /** How many times in a row MONEI refused the key for the last read, after a disconnect. */
      keyRefusals: number().optional(),
      /** Goes up with each unlocked mark; a lock holder writes only over the value it read. */
      markSeq: number(),
      createdAt: number(),
      ...workAttributes,
    }),
  });

  async function get(connectionId: string, paymentId: string) {
    const { Item } = await entity
      .build(GetItemCommand)
      .key(getPaymentKey(connectionId, paymentId))
      .options({ consistent: true })
      .send();
    return Item && { ...Item, connectionId, paymentId };
  }

  type StoredPayment = NonNullable<Awaited<ReturnType<typeof get>>>;

  return {
    get,
    /** Every row, also of the payments that another one replaced. */
    async list(connectionId: string) {
      const { Items = [] } = await table
        .build(QueryCommand)
        .entities(entity)
        .query({ partition: getConnectionPartition(connectionId), range: { beginsWith: rowPrefixes.payment } })
        .options({ consistent: true, maxPages: Infinity })
        .send();
      return Items.map((row) => ({ ...row, connectionId, paymentId: row.SK.slice(rowPrefixes.payment.length) }));
    },
    /** The row of a new payment, with no work yet, for `connections.commitWork`. It fails when it has one. */
    buildCreate(connectionId: string, paymentId: string, fields: PaymentFields): RowWrite {
      return entity
        .build(PutTransaction)
        .item({
          ...getPaymentKey(connectionId, paymentId),
          ...fields,
          markSeq: 0,
          attempts: 0,
          createdAt: Date.now(),
        })
        .options({ condition: { attr: "PK", exists: false } });
    },
    /**
     * One more read of a payment that is no longer the one to pay, in 1 hour. A due time from a
     * callback stays.
     */
    buildLastRead(connectionId: string, paymentId: string): RowWrite {
      const key = getPaymentKey(connectionId, paymentId);
      return entity
        .build(UpdateTransaction)
        .item({
          ...key,
          ...buildRowChanges({ ...noTries, keyRefusals: undefined }),
          ...buildCheckKeys(connectionId, key.SK, Date.now() + LAST_READ_MS),
        })
        .options({ condition: { attr: "PK", exists: true } });
    },
    /** The payment is for the booking `uid` of its chain now. What is due for it does not change. */
    buildMove(connectionId: string, paymentId: string, uid: string): RowWrite {
      return entity
        .build(UpdateTransaction)
        .item({ ...getPaymentKey(connectionId, paymentId), uid })
        .options({ condition: { attr: "PK", exists: true } });
    },
    /** The payment is owed back from now on. It fails when that was so before. */
    buildRefundStart(connectionId: string, paymentId: string): RowWrite {
      const key = getPaymentKey(connectionId, paymentId);
      return entity
        .build(UpdateTransaction)
        .item({
          ...key,
          refund: "refunding",
          ...buildRowChanges(noTries),
          ...buildRowKeys(connectionId, key.SK, { dueAt: Date.now() }),
        })
        .options({
          condition: {
            and: [
              { attr: "PK", exists: true },
              { attr: "refund", exists: false },
            ],
          },
        });
    },
    /**
     * A change of a row by the holder of its chain lock, for `connections.commitWork`. It fails when a
     * mark came in or the refund moved on since `row` was read. `next` replaces both index keys:
     * without it the row has no work left. The refusals of the key in a row are over, unless `changes` says otherwise.
     */
    buildSave(
      { connectionId, paymentId, markSeq, refund, missing }: StoredPayment,
      changes: PaymentChanges,
      next: NextWork,
    ): RowWrite {
      const key = getPaymentKey(connectionId, paymentId);
      return entity
        .build(UpdateTransaction)
        .item({
          ...key,
          ...buildRowChanges({ missing, keyRefusals: undefined, ...changes }),
          ...buildRowKeys(connectionId, key.SK, next),
        })
        .options({
          condition: {
            and: [
              { attr: "markSeq", eq: markSeq },
              refund === undefined ? { attr: "refund", exists: false } : { attr: "refund", eq: refund },
            ],
          },
        });
    },
    /**
     * Makes the row due now, without its chain lock. "unchanged" when there is no row, or its refund
     * has started: from then on the refund decides when the row is due.
     */
    async markDue(connectionId: string, paymentId: string) {
      const key = getPaymentKey(connectionId, paymentId);
      const written = await connections.commitWork(connectionId, [
        entity
          .build(UpdateTransaction)
          .item({ ...key, markSeq: $add(1), ...buildDueKeys(connectionId, key.SK, Date.now()) })
          .options({
            condition: {
              and: [
                { attr: "PK", exists: true },
                { attr: "refund", exists: false },
              ],
            },
          }),
      ]);
      return written === "written" ? "written" : "unchanged";
    },
  };
}

export type PaymentRow = NonNullable<Awaited<ReturnType<ReturnType<typeof createPayments>["get"]>>>;
