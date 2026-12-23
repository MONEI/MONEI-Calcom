import { randomUUID } from "node:crypto";
import { DeleteTableCommand } from "@aws-sdk/client-dynamodb";
import { DeleteCommand, ScanCommand } from "@aws-sdk/lib-dynamodb";
import { afterAll, beforeAll } from "vitest";
import { type AppTable, createTable, ensureLocalTable } from "../../src/db/table.ts";

export function useLocalTable() {
  const tableName = `calcom-monei-test-${randomUUID()}`;
  const endpoint = process.env.DYNAMODB_ENDPOINT;
  const table = createTable({ STAGE: "local", AWS_REGION: "eu-west-1", DYNAMODB_ENDPOINT: endpoint }, tableName);
  const client = table.getDocumentClient();

  beforeAll(async () => {
    if (!endpoint) throw new Error("DYNAMODB_ENDPOINT is required for integration tests");
    await ensureLocalTable(table);
  });
  afterAll(async () => {
    try {
      if (endpoint) await client.send(new DeleteTableCommand({ TableName: tableName }));
    } finally {
      client.destroy();
    }
  });

  return table;
}

/** For tests that run the whole sweep: the rows of earlier tests would take part in it. */
export async function clearTable(table: AppTable) {
  const client = table.getDocumentClient();
  const TableName = table.getName();
  let ExclusiveStartKey: Record<string, unknown> | undefined;
  do {
    const page = await client.send(new ScanCommand({ TableName, ConsistentRead: true, ExclusiveStartKey }));
    const { Items = [] } = page;
    await Promise.all(Items.map(({ PK, SK }) => client.send(new DeleteCommand({ TableName, Key: { PK, SK } }))));
    ExclusiveStartKey = page.LastEvaluatedKey;
  } while (ExclusiveStartKey);
}
