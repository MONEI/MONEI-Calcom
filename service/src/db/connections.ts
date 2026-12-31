import { randomUUID } from "node:crypto";
import { BatchWriteCommand } from "@aws-sdk/lib-dynamodb";
import {
  $add,
  $remove,
  DeleteItemCommand,
  Entity,
  executeTransactWrite,
  GetItemCommand,
  item,
  number,
  PutTransaction,
  QueryCommand,
  record,
  string,
  UpdateItemCommand,
  UpdateTransaction,
} from "dynamodb-toolbox";
import type { Condition } from "dynamodb-toolbox";
import type { ExecuteTransactWriteInput } from "dynamodb-toolbox/entity/actions/transactWrite";
import { z } from "zod";
import {
  hasFailedCondition,
  readFailedConditions,
  retryTransactionConflict,
  writeIfConditionHolds,
} from "./conflicts.ts";
import type { AppTable } from "./table.ts";

/** Connection ids are random UUIDs (`signIn`). */
export const connectionIdSchema = z.uuid();

export const modes = ["test", "live"] as const;
export type Mode = (typeof modes)[number];

const day = 24 * 60 * 60_000;
// A disconnected connection keeps its keys for 30 days for late cancels and refunds. With open rows it
// is kept longer; past 90 days that is reported.
export const RETENTION_MS = 30 * day;
export const MAX_RETENTION_MS = 90 * day;

// Each lost race means another sign-in or a purge got through, so a few turns settle it.
const SIGN_IN_ATTEMPTS = 5;

const connectionStatuses = ["active", "needs_reconnect"] as const;

/** Ciphertexts. */
type EncryptedTokens = { accessToken: string; refreshToken: string };

/** One item write of a transaction, of any entity. */
export type RowWrite = Extract<ExecuteTransactWriteInput[number], { params: unknown }>;

/** The sort-key prefixes of the rows in a connection's partition. */
export const rowPrefixes = { booking: "BK#", payment: "PAY#", eventType: "ET#", mail: "MAIL#" } as const;

/** What the merchant's MONEI key gives access to. */
type MoneiAccount = { moneiAccountId: string; mode: Mode };

/**
 * - "account_changed": the connection has another MONEI account or mode than the caller expects.
 * - "disconnect_over": the merchant signed in again since the disconnect that the work is about.
 * - `unchangedRows`: the positions of the rows whose own condition failed.
 */
type CommitResult = "written" | "account_changed" | "disconnect_over" | { unchangedRows: number[] };

// DynamoDB takes at most 25 deletes in one batch.
const DELETE_BATCH = 25;
const DELETE_ATTEMPTS = 5;

export function getConnectionPartition(connectionId: string) {
  return `CONN#${connectionId}`;
}

function getConnectionKey(connectionId: string) {
  return { PK: getConnectionPartition(connectionId), SK: "CONN" };
}

function getUserKey(calcomUserId: number) {
  return { PK: `CALUSER#${calcomUserId}`, SK: "CONN" };
}

export function createConnections(table: AppTable) {
  const entity = new Entity({
    name: "Connection",
    table,
    timestamps: false,
    schema: item({
      PK: string().key(),
      SK: string().key(),
      connsPK: string().const("CONNS"),
      connectionId: string(),
      calcomUserId: number(),
      calcomEmail: string(),
      locale: string().optional(),
      // The tokens, the webhook secret and the MONEI key are ciphertexts.
      accessToken: string(),
      refreshToken: string(),
      /** Goes up with each new token pair; a refresh writes only over the pair it sent. */
      tokensVersion: number(),
      webhookSecret: string(),
      status: string().enum(...connectionStatuses),
      // The three MONEI fields are absent until the merchant sets a key.
      moneiAccountId: string().optional(),
      mode: string().enum(...modes).optional(),
      moneiKey: string().optional(),
      /**
       * Goes up with each new booking or payment row, each unlocked mark, and each write of an event
       * type whose setup or restore is open. A key change or a purge writes only over the value it
       * read before it looked for open rows.
       */
      keySeq: number(),
      disconnectedAt: number().optional(),
      /** Set when the purge starts: from then on nothing may use the connection again. */
      purgingAt: number().optional(),
      /** The start of the last missed-booking scan that read every booking. */
      lastScanAt: number().optional(),
      /**
       * When each kind of alert was logged last. The sign-in writes the empty map, as DynamoDB sets one
       * entry only of a stored map. Optional, as one row without it must not stop the list of the sweep.
       */
      alerts: record(string(), number()).optional(),
      createdAt: number(),
    }),
  });

  // One connection per Cal.com user. It stays after a disconnect, so that the next sign-in finds the
  // connection that still owes refunds.
  const user = new Entity({
    name: "CalcomUser",
    table,
    timestamps: false,
    schema: item({ PK: string().key(), SK: string().key(), connectionId: string() }),
  });

  async function get(connectionId: string) {
    const { Item } = await entity
      .build(GetItemCommand)
      .key(getConnectionKey(connectionId))
      .options({ consistent: true })
      .send();
    return Item;
  }

  async function findUserConnectionId(calcomUserId: number) {
    const { Item } = await user
      .build(GetItemCommand)
      .key(getUserKey(calcomUserId))
      .options({ consistent: true })
      .send();
    return Item?.connectionId;
  }

  // The base table: the indexes lag, and a row they miss would look closed.
  async function hasRow(connectionId: string, prefix: string, filter: Condition) {
    const { Count = 0 } = await table
      .build(QueryCommand)
      .query({ partition: getConnectionPartition(connectionId), range: { beginsWith: prefix } })
      .options({ consistent: true, maxPages: Infinity, select: "COUNT", filter })
      .send();
    return Count > 0;
  }

  return {
    get,
    async list() {
      const { Items = [] } = await table
        .build(QueryCommand)
        .entities(entity)
        .query({ index: "conns", partition: "CONNS" })
        .options({ maxPages: Infinity })
        .send();
      return Items;
    },
    /**
     * The connection of a Cal.com user who signed in: their own one, connected again with the new
     * tokens, or a new one. `webhookSecret` (a ciphertext) is used only for a new connection.
     * "purging" means that the user's connection is being deleted and nothing changed.
     */
    async signIn({
      webhookSecret,
      ...fields
    }: EncryptedTokens & {
      calcomUserId: number;
      calcomEmail: string;
      locale: string | undefined;
      webhookSecret: string;
    }): Promise<"purging" | { connectionId: string }> {
      const { calcomUserId, locale, ...replaced } = fields;
      for (let attempt = 0; attempt < SIGN_IN_ATTEMPTS; attempt += 1) {
        const knownId = await findUserConnectionId(calcomUserId);
        const known = knownId === undefined ? undefined : await get(knownId);
        if (known?.purgingAt !== undefined) return "purging";

        const connectionId = known?.connectionId ?? randomUUID();
        const written = await writeIfConditionHolds(() =>
          known
            ? entity
                .build(UpdateItemCommand)
                .item({
                  ...getConnectionKey(connectionId),
                  ...replaced,
                  locale: locale ?? $remove(),
                  tokensVersion: $add(1),
                  status: "active",
                  disconnectedAt: $remove(),
                })
                .options({
                  condition: {
                    and: [
                      { attr: "PK", exists: true },
                      { attr: "purgingAt", exists: false },
                    ],
                  },
                })
                .send()
            : executeTransactWrite(
                entity
                  .build(PutTransaction)
                  .item({
                    ...getConnectionKey(connectionId),
                    ...fields,
                    connsPK: "CONNS",
                    connectionId,
                    tokensVersion: 1,
                    webhookSecret,
                    status: "active",
                    keySeq: 0,
                    alerts: {},
                    createdAt: Date.now(),
                  })
                  .options({ condition: { attr: "PK", exists: false } }),
                user
                  .build(PutTransaction)
                  .item({ ...getUserKey(calcomUserId), connectionId })
                  .options({
                    condition:
                      knownId === undefined
                        ? { attr: "PK", exists: false }
                        : { attr: "connectionId", eq: knownId },
                  }),
              ),
        );
        if (written === "written") return { connectionId };
      }
      throw new Error("Could not save the Cal.com sign-in");
    },
    /**
     * Stores the result of a refresh that sent the pair of `sentVersion`. Unchanged when the pair is
     * no longer that one (a sign-in replaced it) or the connection is gone.
     */
    async saveRefresh(connectionId: string, sentVersion: number, result: EncryptedTokens | "grant_ended") {
      const changes =
        result === "grant_ended" ? { status: "needs_reconnect" as const } : { ...result, tokensVersion: $add(1) };
      return writeIfConditionHolds(() =>
        entity
          .build(UpdateItemCommand)
          .item({ ...getConnectionKey(connectionId), ...changes })
          .options({ condition: { attr: "tokensVersion", eq: sentVersion } })
          .send(),
      );
    },
    /**
     * Writes rows of the connection in one transaction, together with the `keySeq` step that stops a
     * key change or a purge from crossing the work. Nothing is written unless every row's own
     * condition holds, with `account` also only while the connection has that MONEI account and
     * mode, and with `disconnectedAt` only while that disconnect lasts. Throws when the connection is
     * gone or being purged, as the work would be lost, and with `needsConnected` also when it is
     * disconnected.
     */
    async commitWork(
      connectionId: string,
      rows: RowWrite[],
      {
        needsConnected = false,
        disconnectedAt,
        account,
      }: { needsConnected?: boolean; disconnectedAt?: number; account?: MoneiAccount } = {},
    ): Promise<CommitResult> {
      try {
        await retryTransactionConflict(() =>
          executeTransactWrite(
            entity
              .build(UpdateTransaction)
              .item({ ...getConnectionKey(connectionId), keySeq: $add(1) })
              .options({
                condition: {
                  and: [
                    { attr: "PK", exists: true },
                    { attr: "purgingAt", exists: false },
                    ...(needsConnected ? [{ attr: "disconnectedAt", exists: false } as const] : []),
                    ...(disconnectedAt === undefined ? [] : [{ attr: "disconnectedAt", eq: disconnectedAt } as const]),
                    ...(account
                      ? [
                          { attr: "moneiAccountId", eq: account.moneiAccountId } as const,
                          { attr: "mode", eq: account.mode } as const,
                        ]
                      : []),
                  ],
                },
              }),
            ...rows,
          ),
        );
        return "written";
      } catch (error) {
        const failed = readFailedConditions(error);
        if (failed.length === 0) throw error;
        if (!failed.includes(0)) return { unchangedRows: failed.map((position) => position - 1) };
        // One condition covers the whole connection, so only a new read tells which part failed.
        const connection = await get(connectionId);
        const canWork =
          connection !== undefined &&
          connection.purgingAt === undefined &&
          !(needsConnected && connection.disconnectedAt !== undefined);
        if (canWork && disconnectedAt !== undefined && connection.disconnectedAt !== disconnectedAt) return "disconnect_over";
        if (account && canWork) return "account_changed";
        throw new Error("The connection is gone, disconnected or being purged", { cause: error });
      }
    },
    /**
     * Whether a booking, payment or event type still needs the connection's MONEI key, and the
     * connection as it was before that check. A write that relies on the answer must be conditional
     * on this `keySeq`: the check reads several pages, and rows can change between them.
     */
    async readOpenRows(connectionId: string) {
      const connection = await get(connectionId);
      if (!connection) return undefined;
      const withWork = {
        or: [
          { attr: "duePK", exists: true },
          { attr: "checkPK", exists: true },
        ],
      } satisfies Condition;
      const found = await Promise.all([
        hasRow(connectionId, rowPrefixes.booking, withWork),
        hasRow(connectionId, rowPrefixes.payment, withWork),
        // An enabled event type keeps its drift check for good, so only the status tells.
        hasRow(connectionId, rowPrefixes.eventType, { attr: "status", in: ["enabling", "restoring"] }),
      ]);
      return { connection, hasOpenRows: found.includes(true) };
    },
    /**
     * Stores a verified MONEI key (a ciphertext), unless work came in since `keySeq` was read. `hasOlderKey`:
     * the write replaced a key. It is also true when the client sent a write again that had worked.
     */
    async setMoneiKey(
      connectionId: string,
      keySeq: number,
      fields: { moneiKey: string; moneiAccountId: string; mode: Mode },
    ) {
      try {
        const { Attributes } = await retryTransactionConflict(() =>
          entity
            .build(UpdateItemCommand)
            .item({ ...getConnectionKey(connectionId), ...fields })
            .options({
              // Another Connect can store a key after any read before this write.
              returnValues: "UPDATED_OLD",
              condition: {
                and: [
                  { attr: "keySeq", eq: keySeq },
                  { attr: "disconnectedAt", exists: false },
                ],
              },
            })
            .send(),
        );
        return { hasOlderKey: Attributes?.moneiKey !== undefined };
      } catch (error) {
        if (hasFailedCondition(error)) return "unchanged";
        throw error;
      }
    },
    /** The tokens and the MONEI key stay: open bookings and refunds still need them. */
    async disconnect(connectionId: string) {
      return writeIfConditionHolds(() =>
        entity
          .build(UpdateItemCommand)
          .item({ ...getConnectionKey(connectionId), disconnectedAt: Date.now() })
          .options({
            condition: {
              and: [
                { attr: "PK", exists: true },
                // The retention time counts from the first disconnect.
                { attr: "disconnectedAt", exists: false },
              ],
            },
          })
          .send(),
      );
    },
    /** `scannedAt` is when the scan began: a booking made while it ran belongs to the next one. */
    async saveScan(connectionId: string, scannedAt: number) {
      return writeIfConditionHolds(() =>
        entity
          .build(UpdateItemCommand)
          .item({ ...getConnectionKey(connectionId), lastScanAt: scannedAt })
          .options({ condition: { attr: "PK", exists: true } })
          .send(),
      );
    },
    /** Keeps when an alert of this kind was logged. "unchanged" when the connection is gone. */
    async saveAlert(connectionId: string, kind: string) {
      return writeIfConditionHolds(() =>
        entity
          .build(UpdateItemCommand)
          // One entry, not the map: another worker can save another kind at this moment.
          .item({ ...getConnectionKey(connectionId), alerts: { [kind]: Date.now() } })
          .options({ condition: { attr: "PK", exists: true } })
          .send(),
      );
    },
    /**
     * Closes a disconnected connection for good. "unchanged" when work or a sign-in came in since
     * `readOpenRows` returned this connection.
     */
    async startPurge({ connectionId, disconnectedAt, keySeq }: { connectionId: string; disconnectedAt: number; keySeq: number }) {
      return writeIfConditionHolds(() =>
        entity
          .build(UpdateItemCommand)
          .item({ ...getConnectionKey(connectionId), purgingAt: Date.now() })
          .options({
            condition: {
              and: [
                { attr: "disconnectedAt", eq: disconnectedAt },
                { attr: "keySeq", eq: keySeq },
              ],
            },
          })
          .send(),
      );
    },
    /**
     * Deletes every row of a connection whose purge started. The connection's own row goes last, so
     * that the next sweep still finds a purge that stopped half way.
     */
    async finishPurge({ connectionId, calcomUserId }: { connectionId: string; calcomUserId: number }) {
      const { Items = [] } = await table
        .build(QueryCommand)
        .query({ partition: getConnectionPartition(connectionId) })
        .options({ consistent: true, maxPages: Infinity, attributes: ["PK", "SK"] })
        .send();
      const { SK: connectionKey } = getConnectionKey(connectionId);
      await deleteRows(Items.map(({ SK }) => String(SK)).filter((SK) => SK !== connectionKey));

      // A sign-in at this moment can have given the user a new connection.
      await writeIfConditionHolds(() =>
        user
          .build(DeleteItemCommand)
          .key(getUserKey(calcomUserId))
          .options({ condition: { attr: "connectionId", eq: connectionId } })
          .send(),
      );
      await entity
        .build(DeleteItemCommand)
        .key(getConnectionKey(connectionId))
        .send();

      async function deleteRows(rowKeys: string[]) {
        const tableName = table.getName();
        for (let start = 0; start < rowKeys.length; start += DELETE_BATCH) {
          let requests = rowKeys
            .slice(start, start + DELETE_BATCH)
            .map((SK) => ({ DeleteRequest: { Key: { PK: getConnectionPartition(connectionId), SK } } }));
          for (let attempt = 0; requests.length > 0; attempt += 1) {
            // The next sweep goes on with the rest.
            if (attempt === DELETE_ATTEMPTS) throw new Error("The purge left rows that DynamoDB did not take");
            const { UnprocessedItems } = await table
              .getDocumentClient()
              .send(new BatchWriteCommand({ RequestItems: { [tableName]: requests } }));
            requests = (UnprocessedItems?.[tableName] ?? []) as typeof requests;
          }
        }
      }
    },
  };
}

export type Connections = ReturnType<typeof createConnections>;
export type Connection = NonNullable<Awaited<ReturnType<Connections["get"]>>>;
