import { randomBytes } from "node:crypto";
import { SSMClient } from "@aws-sdk/client-ssm";
import { afterEach, expect, it, vi } from "vitest";
import { createSecrets } from "../../src/crypto/secrets.ts";
import { readEnv } from "../../src/env.ts";

function createSecretsWithKey(encryptionKey: string) {
  return createSecrets(
    readEnv({
      STAGE: "local",
      PUBLIC_BASE_URL: "https://app.example.test",
      AWS_REGION: "eu-west-1",
      ENCRYPTION_KEY: encryptionKey,
      CALCOM_CLIENT_ID: "test-client",
      CALCOM_CLIENT_SECRET: "test-client-secret",
    }),
  );
}

function createDeployedSecrets() {
  return createSecrets(
    readEnv({
      STAGE: "dev",
      PUBLIC_BASE_URL: "https://calcom.example.test",
      AWS_REGION: "eu-west-1",
      CALCOM_CLIENT_ID: "test-client",
    }),
  );
}

afterEach(() => {
  vi.restoreAllMocks();
});

const secrets = createSecretsWithKey(randomBytes(32).toString("base64url"));

it("refuses a secret encrypted with another key", async () => {
  const other = createSecretsWithKey(randomBytes(32).toString("base64url"));
  const encrypted = await other.encrypt("credential fixture");

  await expect(secrets.decrypt(encrypted)).rejects.toThrow();
});

it("refuses an encrypted secret when one ciphertext byte was altered", async () => {
  const encrypted = await secrets.encrypt("credential fixture");
  expect(await secrets.decrypt(encrypted)).toBe("credential fixture");

  const [version, iv, payload] = encrypted.split(".");
  const bytes = Buffer.from(payload, "base64url");
  bytes[0] ^= 1;
  await expect(
    secrets.decrypt(`${version}.${iv}.${bytes.toString("base64url")}`),
  ).rejects.toThrow();
});

it("derives a fixed session key, so a deploy does not sign every merchant out", async () => {
  const fixed = createSecretsWithKey("a".repeat(43));

  expect((await fixed.deriveSessionKey()).toString("hex")).toBe(
    "3435cf29d0585b99cd620593a0810ab0c9a827c7acc257a4242f9d6eee566c93",
  );
});

// Without decryption SSM returns the ciphertext, and every Cal.com sign-in fails.
it("reads a deployed stage's Cal.com client secret from its SSM parameter, decrypted", async () => {
  vi.spyOn(SSMClient.prototype, "send").mockImplementation((async ({ input }: { input: object }) => ({
    Parameter: { Value: `value of ${JSON.stringify(input)}` },
  })) as unknown as typeof SSMClient.prototype.send);

  expect(await createDeployedSecrets().getCalcomClientSecret()).toBe(
    'value of {"Name":"/calcom-monei/dev/calcom-client-secret","WithDecryption":true}',
  );
});

// A cached failure would break every sign-in and decrypt until AWS recycles the container.
it("reads SSM again after a failed read", async () => {
  vi.spyOn(SSMClient.prototype, "send")
    .mockImplementationOnce(() => Promise.reject(new Error("Rate exceeded")))
    .mockImplementationOnce((() => Promise.resolve({ Parameter: { Value: "client-secret" } })) as never);
  const deployed = createDeployedSecrets();

  await expect(deployed.getCalcomClientSecret()).rejects.toThrow("Rate exceeded");
  expect(await deployed.getCalcomClientSecret()).toBe("client-secret");
});
