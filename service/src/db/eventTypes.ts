import {
  any,
  DeleteItemCommand,
  Entity,
  GetItemCommand,
  item,
  list,
  map,
  number,
  PutItemCommand,
  PutTransaction,
  QueryCommand,
  string,
} from "dynamodb-toolbox";
import type { CalcomConfirmationPolicy } from "../calcom/schemas.ts";
import { type EventTypeStatus, eventTypeStatuses } from "../eventTypes/options.ts";
import { writeIfConditionHolds } from "./conflicts.ts";
import { type Connections, getConnectionPartition, rowPrefixes } from "./connections.ts";
import { buildCheckKeys, buildDueKeys, type Tries, workAttributes } from "./due.ts";
import type { AppTable } from "./table.ts";

const DRIFT_CHECK_MS = 60 * 60_000;

/** Why MONEI payments are off for an event type, or `broken` for it. `reasonTexts` has the texts. */
const eventTypeReasons = [
  "seats",
  "recurring",
  "other_owner",
  "other_app",
  "no_email",
  "deleted",
  /** Cal.com did not accept our settings. */
  "refused",
] as const;
export type EventTypeReason = (typeof eventTypeReasons)[number];

export type EventTypeFields = Tries & {
  title: string;
  /** Minor units. */
  amount: number;
  currency: string;
  paymentMethods: string[];
  /** Absent: a cancel is never refunded. 0 means until `start`. */
  refundHoursBefore?: number;
  /** Epoch ms. A booking created earlier is not ours. */
  enabledAt: number;
  /** What `restore` puts back; absent on a `stopped` row, which has nothing left to restore. */
  original?: { confirmationPolicy: CalcomConfirmationPolicy };
  /**
   * Epoch ms, on `restoring`: when the merchant turned payments off, or we stopped them. A booking created
   * later is the merchant's to answer, also while Cal.com still has our policy.
   */
  releasedAt?: number;
  status: EventTypeStatus;
  /** On `restoring`: the restore ends as `stopped` with it. Without one the row is deleted. */
  reason?: EventTypeReason;
};

/** The index keys follow from the status, so a row never misses the sweep or stays in it for good. */
function buildWorkKeys(connectionId: string, rowKey: string, status: EventTypeFields["status"], workAt?: number) {
  if (status === "stopped") return {};
  if (status === "enabling" || status === "restoring") {
    return buildDueKeys(connectionId, rowKey, workAt ?? Date.now());
  }
  return buildCheckKeys(connectionId, rowKey, workAt ?? Date.now() + DRIFT_CHECK_MS);
}

/** Whether Cal.com holds each booking of the type for us. */
export function isEnabled({ status }: Pick<EventTypeFields, "status">) {
  return status === "enabling" || status === "ok" || status === "broken";
}

/** The Cal.com event types that take MONEI payments. Callers hold the type's `et#` lock to write. */
export function createEventTypes(table: AppTable, connections: Connections) {
  const entity = new Entity({
    name: "EventType",
    table,
    timestamps: false,
    schema: item({
      PK: string().key(),
      SK: string().key(),
      connectionId: string(),
      eventTypeId: number(),
      title: string(),
      amount: number(),
      currency: string(),
      paymentMethods: list(string()),
      refundHoursBefore: number().optional(),
      enabledAt: number(),
      original: map({ confirmationPolicy: any().castAs<CalcomConfirmationPolicy>() }).optional(),
      releasedAt: number().optional(),
      status: string().enum(...eventTypeStatuses),
      reason: string()
        .enum(...eventTypeReasons)
        .optional(),
      /** Goes up with each write; a worker that outlived its lock writes nothing. */
      version: number(),
      ...workAttributes,
    }),
  });

  function getKey(connectionId: string, eventTypeId: number) {
    return { PK: getConnectionPartition(connectionId), SK: `${rowPrefixes.eventType}${eventTypeId}` };
  }

  async function get(connectionId: string, eventTypeId: number) {
    const { Item } = await entity
      .build(GetItemCommand)
      .key(getKey(connectionId, eventTypeId))
      .options({ consistent: true })
      .send();
    return Item;
  }

  async function listAll(connectionId: string) {
    const { Items = [] } = await table
      .build(QueryCommand)
      .entities(entity)
      .query({ partition: getConnectionPartition(connectionId), range: { beginsWith: rowPrefixes.eventType } })
      .options({ consistent: true, maxPages: Infinity })
      .send();
    return Items;
  }

  return {
    get,
    /** Every row, also the ones that are off or on the way there. */
    list: listAll,
    /**
     * The event types that take payments: every booking of theirs waits for our answer, also while
     * the setup is not complete.
     */
    async listEnabled(connectionId: string) {
      return (await listAll(connectionId)).filter(isEnabled);
    },
    /**
     * Writes the whole row over `previous`, the row as it was read (undefined: there was none), and
     * returns it. `workAt` is when the sweep reads it next: by default now while its setup or
     * restore is open, else in one hour. Throws when another worker changed the row.
     */
    async save(
      { connectionId, eventTypeId }: { connectionId: string; eventTypeId: number },
      previous: { version: number } | undefined,
      fields: EventTypeFields,
      { workAt }: { workAt?: number } = {},
    ) {
      const key = getKey(connectionId, eventTypeId);
      const row = {
        ...fields,
        ...key,
        connectionId,
        eventTypeId,
        version: (previous?.version ?? 0) + 1,
        duePK: undefined,
        dueSK: undefined,
        checkPK: undefined,
        checkSK: undefined,
        ...buildWorkKeys(connectionId, key.SK, fields.status, workAt),
      };
      const condition = previous
        ? ({ attr: "version", eq: previous.version } as const)
        : ({ attr: "PK", exists: false } as const);
      // An open setup or restore stops a change of the MONEI key and the purge.
      const isOpen = fields.status === "enabling" || fields.status === "restoring";
      const written = isOpen
        ? await connections.commitWork(connectionId, [entity.build(PutTransaction).item(row).options({ condition })], {
            // A restore goes on after a disconnect; a setup must not start any more.
            needsConnected: fields.status === "enabling",
          })
        : await writeIfConditionHolds(() => entity.build(PutItemCommand).item(row).options({ condition }).send());
      if (written !== "written") throw new Error("Another worker changed the event type");
      return row;
    },
    /** Throws when another worker changed the row. */
    async remove({ connectionId, eventTypeId, version }: { connectionId: string; eventTypeId: number; version: number }) {
      const written = await writeIfConditionHolds(() =>
        entity
          .build(DeleteItemCommand)
          .key(getKey(connectionId, eventTypeId))
          .options({ condition: { attr: "version", eq: version } })
          .send(),
      );
      if (written === "unchanged") throw new Error("Another worker changed the event type");
    },
  };
}

export type EventTypeRow = NonNullable<Awaited<ReturnType<ReturnType<typeof createEventTypes>["get"]>>>;
