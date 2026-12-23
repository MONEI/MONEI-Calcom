import { describe, expect, it } from "vitest";
import { readEnv } from "../../src/env.ts";

const prod = {
  STAGE: "prod",
  AWS_REGION: "eu-west-1",
  PUBLIC_BASE_URL: "https://calcom.monei.com/",
  CALCOM_CLIENT_ID: "test-client",
};

describe("readEnv", () => {
  it("refuses STAGE=local without an encryption key, so local data is never stored unencrypted", () => {
    expect(() => readEnv({ ...prod, STAGE: "local", CALCOM_CLIENT_SECRET: "test-client-secret" })).toThrow(
      expect.objectContaining({
        issues: [
          {
            code: "custom",
            path: ["ENCRYPTION_KEY"],
            message: "STAGE=local requires a base64url-encoded 32-byte encryption key",
          },
        ],
      }),
    );
  });

  it("refuses the serverless.yml placeholder origin, so a deploy without PUBLIC_BASE_URL sends no webhook to it", () => {
    expect(() => readEnv({ ...prod, PUBLIC_BASE_URL: "https://calcom.example.invalid" })).toThrow(
      expect.objectContaining({
        issues: [{ code: "custom", path: ["PUBLIC_BASE_URL"], message: "Set the public HTTPS origin of the app" }],
      }),
    );
  });

  // The deployed stack routes only /api/* to the app, so with a path every API call would be a 404.
  it("refuses a PUBLIC_BASE_URL with a path", () => {
    expect(() => readEnv({ ...prod, PUBLIC_BASE_URL: "https://monei.example.test/calcom" })).toThrow(
      expect.objectContaining({
        issues: [
          expect.objectContaining({ path: ["PUBLIC_BASE_URL"], message: "Expected an origin without a path" }),
        ],
      }),
    );
  });

  it.each(["CALCOM_API_URL", "CALCOM_APP_URL"])(
    "refuses %s outside local, so production cannot send Cal.com tokens or merchants to another host",
    (name) => {
      expect(() => readEnv({ ...prod, [name]: "https://calcom.attacker.test" })).toThrow(
        expect.objectContaining({
          issues: [{ code: "custom", path: [name], message: "Only allowed with STAGE=local" }],
        }),
      );
    },
  );

  it("refuses the client secret in the environment of a deployed stage, so it stays in SSM only", () => {
    expect(() => readEnv({ ...prod, CALCOM_CLIENT_SECRET: "test-client-secret" })).toThrow(
      expect.objectContaining({
        issues: [{ code: "custom", path: ["CALCOM_CLIENT_SECRET"], message: "Only allowed with STAGE=local" }],
      }),
    );
  });

  // A dev value left in prod gives real bookers 15 minutes to read a mail and pay.
  it("refuses a lowered DEADLINE_MINUTES in prod and accepts it in dev", () => {
    expect(() => readEnv({ ...prod, DEADLINE_MINUTES: "15" })).toThrow(
      expect.objectContaining({
        issues: [{ code: "custom", path: ["DEADLINE_MINUTES"], message: "Not allowed with STAGE=prod" }],
      }),
    );
    expect(readEnv({ ...prod, STAGE: "dev", DEADLINE_MINUTES: "15" }).DEADLINE_MINUTES).toBe(15);
  });

  it("parses a production env with the public Cal.com and Connect hosts and a 2-hour deadline", () => {
    expect(readEnv(prod)).toEqual({
      STAGE: "prod",
      AWS_REGION: "eu-west-1",
      PUBLIC_BASE_URL: "https://calcom.monei.com",
      CALCOM_CLIENT_ID: "test-client",
      CALCOM_API_URL: "https://api.cal.com",
      MONEI_CONNECT_URL: "https://oauth.monei.com",
      CALCOM_APP_URL: "https://app.cal.com",
      DEADLINE_MINUTES: 120,
      PORT: 3000,
    });
  });
});
