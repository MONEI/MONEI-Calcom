import { DeleteItemCommand, Entity, item, number, PutItemCommand, string } from "dynamodb-toolbox";
import { z } from "zod";
import { hasFailedCondition } from "./conflicts.ts";
import { type Mode, modes } from "./connections.ts";
import type { AppTable } from "./table.ts";

export const CONNECT_STATE_LIFETIME_SECONDS = 10 * 60;

/** States are 32 random bytes in base64url. */
export const connectStateSchema = z.string().regex(/^[A-Za-z0-9_-]{43}$/);

function getStateKey(state: string) {
  return { PK: `STATE#${state}`, SK: "STATE" };
}

const connectKinds = ["calcom", "monei"] as const;
/** The flow a state belongs to: the Cal.com sign-in, or Connect with MONEI. */
export type ConnectKind = (typeof connectKinds)[number];

export type ConnectStateFields = { nonceHash: string } & (
  | { kind: "calcom" }
  | { kind: "monei"; mode: Mode; verifier: string; connectionId: string }
);

export function createConnectStates(table: AppTable) {
  const entity = new Entity({
    name: "ConnectState",
    table,
    timestamps: false,
    schema: item({
      PK: string().key(),
      SK: string().key(),
      kind: string().enum(...connectKinds),
      // The next three are set only for the `monei` kind.
      connectionId: string().optional(),
      mode: string().enum(...modes).optional(),
      verifier: string().optional(),
      nonceHash: string(),
      expiresAt: number(),
    }),
  });

  return {
    async create(state: string, fields: ConnectStateFields) {
      await entity
        .build(PutItemCommand)
        .item({
          ...getStateKey(state),
          ...fields,
          expiresAt: Math.floor(Date.now() / 1000) + CONNECT_STATE_LIFETIME_SECONDS,
        })
        .options({ condition: { attr: "PK", exists: false } })
        .send();
    },
    /**
     * Returns the state once, only to its own flow, to the browser holding its nonce and before it
     * expires. A refused call leaves the state in place.
     */
    async consume(state: string, kind: ConnectKind, nonceHash: string) {
      try {
        const { Attributes } = await entity
          .build(DeleteItemCommand)
          .key(getStateKey(state))
          .options({
            returnValues: "ALL_OLD",
            condition: {
              and: [
                { attr: "kind", eq: kind },
                { attr: "nonceHash", eq: nonceHash },
                { attr: "expiresAt", gt: Math.floor(Date.now() / 1000) },
              ],
            },
          })
          .send();
        return Attributes;
      } catch (error) {
        if (hasFailedCondition(error)) return undefined;
        throw error;
      }
    },
  };
}
