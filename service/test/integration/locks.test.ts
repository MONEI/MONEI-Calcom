import { PutCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { expect, it } from "vitest";
import { createLocks } from "../../src/db/locks.ts";
import { useLocalTable } from "./localTable.ts";

const table = useLocalTable();
const client = table.getDocumentClient();
const { runWithLock } = createLocks(table);

/** A worker that holds the lock from `entered` until `leave`. */
function startWorker(lockKey: string) {
  const entered = Promise.withResolvers<void>();
  const left = Promise.withResolvers<void>();
  const done = runWithLock("connection", lockKey, () => {
    entered.resolve();
    return left.promise;
  });
  return { entered: entered.promise, leave: left.resolve, done };
}

function tryLock(lockKey: string) {
  return runWithLock("connection", lockKey, async () => "ran");
}

it("lets only one concurrent worker run", async () => {
  const workers = [startWorker("chain#concurrent"), startWorker("chain#concurrent")];

  expect(await Promise.race(workers.map(({ done }) => done))).toBe("held");

  for (const { leave } of workers) leave();
  const outcomes = await Promise.all(workers.map(({ done }) => done));
  expect(outcomes.filter((outcome) => outcome === "held")).toHaveLength(1);
});

it("takes an expired row without waiting for DynamoDB TTL cleanup", async () => {
  await client.send(
    new PutCommand({
      TableName: table.getName(),
      Item: { PK: "LOCK#connection#chain#expired", SK: "LOCK", expiresAt: Math.floor(Date.now() / 1000) - 10 },
    }),
  );

  expect(await tryLock("chain#expired")).toEqual({ value: "ran" });
});

// Else one Cal.com outage blocks the event type for the whole lease.
it("releases the lock when the run throws", async () => {
  const failed = runWithLock("connection", "chain#thrown", () => Promise.reject(new Error("Run failed")));
  await expect(failed).rejects.toThrow("Run failed");

  expect(await tryLock("chain#thrown")).toEqual({ value: "ran" });
});

it("keeps a successor's lock when an earlier worker ends after its lease", async () => {
  const original = startWorker("chain#reclaimed");
  await original.entered;
  await client.send(
    new UpdateCommand({
      TableName: table.getName(),
      Key: { PK: "LOCK#connection#chain#reclaimed", SK: "LOCK" },
      UpdateExpression: "SET expiresAt = :past",
      ExpressionAttributeValues: { ":past": Math.floor(Date.now() / 1000) - 10 },
    }),
  );
  const successor = startWorker("chain#reclaimed");
  await successor.entered;

  original.leave();
  await original.done;

  expect(await tryLock("chain#reclaimed")).toBe("held");
  successor.leave();
  await successor.done;
});
