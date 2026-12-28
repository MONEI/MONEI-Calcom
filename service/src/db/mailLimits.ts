import { createHash } from "node:crypto";
import { $add, Entity, GetItemCommand, item, number, string, UpdateTransaction } from "dynamodb-toolbox";
import { getConnectionPartition, type Mode, rowPrefixes, type RowWrite } from "./connections.ts";
import type { AppTable } from "./table.ts";

const CONNECTION_LIMIT = 100;
const ADDRESS_LIMIT = 20;
const KEEP_SECONDS = 2 * 24 * 60 * 60;

/** One mailbox can write its address in several ways: a +tag and the case do not count. */
function hashAddress(email: string) {
  const mailbox = email.trim().toLowerCase().replace(/\+[^@]*(?=@)/, "");
  return createHash("sha256").update(mailbox).digest("hex");
}

/** How many bookers got a link, per UTC day: of one connection, and at one address. */
export function createMailLimits(table: AppTable) {
  const entity = new Entity({
    name: "MailCount",
    table,
    timestamps: false,
    schema: item({ PK: string().key(), SK: string().key(), count: number(), expiresAt: number() }),
  });

  function getKeys(connectionId: string, email: string) {
    const PK = getConnectionPartition(connectionId);
    const today = `${rowPrefixes.mail}${new Date().toISOString().slice(0, 10)}`;
    return { connection: { PK, SK: today }, address: { PK, SK: `${today}#${hashAddress(email)}` } };
  }

  async function readCount(key: { PK: string; SK: string }) {
    const { Item } = await entity.build(GetItemCommand).key(key).options({ consistent: true }).send();
    return Item?.count ?? 0;
  }

  return {
    /** The limit that one more link would pass. A test link goes to the merchant only, so its address has none. */
    async findReached(connectionId: string, email: string, mode: Mode): Promise<"connection" | "address" | undefined> {
      const keys = getKeys(connectionId, email);
      if ((await readCount(keys.connection)) >= CONNECTION_LIMIT) return "connection";
      if (mode === "live" && (await readCount(keys.address)) >= ADDRESS_LIMIT) return "address";
      return undefined;
    },
    /** Counts one link, for `connections.commitWork`. */
    buildCount(connectionId: string, email: string): RowWrite[] {
      const expiresAt = Math.floor(Date.now() / 1000) + KEEP_SECONDS;
      return Object.values(getKeys(connectionId, email)).map((key) =>
        entity.build(UpdateTransaction).item({ ...key, count: $add(1), expiresAt }),
      );
    },
  };
}
