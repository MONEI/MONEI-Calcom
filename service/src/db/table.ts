import { CreateTableCommand, DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { Table } from "dynamodb-toolbox";
import type { Env } from "../env.ts";

const indexes = {
  conns: {
    type: "global",
    partitionKey: { name: "connsPK", type: "string" },
    sortKey: { name: "connectionId", type: "string" },
  },
  due: {
    type: "global",
    partitionKey: { name: "duePK", type: "string" },
    sortKey: { name: "dueSK", type: "string" },
  },
  check: {
    type: "global",
    partitionKey: { name: "checkPK", type: "string" },
    sortKey: { name: "checkSK", type: "string" },
  },
} as const;

export function createTable(
  env: Pick<Env, "STAGE" | "AWS_REGION" | "DYNAMODB_ENDPOINT">,
  name = `calcom-monei-${env.STAGE}`,
) {
  const client = new DynamoDBClient({
    region: env.AWS_REGION,
    endpoint: env.DYNAMODB_ENDPOINT,
    ...(env.STAGE === "local" &&
      env.DYNAMODB_ENDPOINT && {
        credentials: { accessKeyId: "local", secretAccessKey: "local" },
      }),
  });

  return new Table({
    name,
    partitionKey: { name: "PK", type: "string" },
    sortKey: { name: "SK", type: "string" },
    indexes,
    documentClient: DynamoDBDocumentClient.from(client, {
      marshallOptions: { removeUndefinedValues: true },
    }),
  });
}

export type AppTable = ReturnType<typeof createTable>;

export async function ensureLocalTable(table: AppTable) {
  const client = table.getDocumentClient();
  try {
    await client.send(
      new CreateTableCommand({
        TableName: table.getName(),
        KeySchema: [
          { AttributeName: "PK", KeyType: "HASH" },
          { AttributeName: "SK", KeyType: "RANGE" },
        ],
        AttributeDefinitions: [
          { AttributeName: "PK", AttributeType: "S" },
          { AttributeName: "SK", AttributeType: "S" },
          ...Object.values(indexes).flatMap(({ partitionKey, sortKey }) => [
            { AttributeName: partitionKey.name, AttributeType: "S" as const },
            { AttributeName: sortKey.name, AttributeType: "S" as const },
          ]),
        ],
        GlobalSecondaryIndexes: Object.entries(indexes).map(([name, { partitionKey, sortKey }]) => ({
          IndexName: name,
          KeySchema: [
            { AttributeName: partitionKey.name, KeyType: "HASH" as const },
            { AttributeName: sortKey.name, KeyType: "RANGE" as const },
          ],
          Projection: { ProjectionType: "ALL" as const },
        })),
        BillingMode: "PAY_PER_REQUEST",
      }),
    );
  } catch (error) {
    if (!(error instanceof Error) || error.name !== "ResourceInUseException") {
      throw error;
    }
  }
}
