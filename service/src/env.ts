import { z } from "zod";
import { encryptionKeyPattern } from "./crypto/secrets.ts";

const httpUrl = z.url({ protocol: /^https?$/ }).refine((value) => {
  const url = URL.parse(value);
  return url && !url.username && !url.password && !url.search && !url.hash;
}, "Expected an HTTP URL without credentials, a query string, or a fragment");

const originUrl = httpUrl
  .refine((value) => URL.parse(value)?.pathname === "/", "Expected an origin without a path")
  .transform((value) => new URL(value).origin);

// The time a booker has to pay, as the payment mail and the docs promise it.
const DEFAULT_DEADLINE_MINUTES = 120;

const schema = z
  .object({
    STAGE: z.string().regex(/^[a-z0-9-]+$/),
    PUBLIC_BASE_URL: originUrl,
    MONEI_CONNECT_URL: originUrl.default("https://oauth.monei.com"),
    AWS_REGION: z.string().min(1),
    DYNAMODB_ENDPOINT: httpUrl.optional(),
    ENCRYPTION_KEY: z.string().optional(),
    PORT: z.coerce.number().int().min(1).max(65535).default(3000),
    CALCOM_CLIENT_ID: z.string().min(1),
    /** For STAGE=local only: a deployed stage reads the secret from SSM. */
    CALCOM_CLIENT_SECRET: z.string().optional(),
    CALCOM_API_URL: originUrl.optional(),
    CALCOM_APP_URL: originUrl.optional(),
    DEADLINE_MINUTES: z.coerce.number().int().min(1).default(DEFAULT_DEADLINE_MINUTES),
  })
  .superRefine((env, ctx) => {
    if (env.STAGE === "local") {
      if (!env.ENCRYPTION_KEY || !encryptionKeyPattern.test(env.ENCRYPTION_KEY)) {
        ctx.addIssue({
          code: "custom",
          path: ["ENCRYPTION_KEY"],
          message: "STAGE=local requires a base64url-encoded 32-byte encryption key",
        });
      }
      if (!env.CALCOM_CLIENT_SECRET) {
        ctx.addIssue({
          code: "custom",
          path: ["CALCOM_CLIENT_SECRET"],
          message: "STAGE=local requires the Cal.com client secret",
        });
      }
      return;
    }

    for (const key of ["ENCRYPTION_KEY", "CALCOM_CLIENT_SECRET", "CALCOM_API_URL", "CALCOM_APP_URL"] as const) {
      if (env[key] !== undefined) {
        ctx.addIssue({ code: "custom", path: [key], message: "Only allowed with STAGE=local" });
      }
    }
    const publicUrl = URL.parse(env.PUBLIC_BASE_URL);
    if (publicUrl?.protocol !== "https:") {
      ctx.addIssue({ code: "custom", path: ["PUBLIC_BASE_URL"], message: "HTTPS is required" });
    }
    // serverless.yml falls back to a `.invalid` placeholder; MONEI callbacks and
    // Cal.com webhooks would go there, so the app refuses to start instead.
    if (publicUrl?.hostname.endsWith(".invalid")) {
      ctx.addIssue({ code: "custom", path: ["PUBLIC_BASE_URL"], message: "Set the public HTTPS origin of the app" });
    }
    if (env.STAGE === "prod" && env.DEADLINE_MINUTES !== DEFAULT_DEADLINE_MINUTES) {
      ctx.addIssue({ code: "custom", path: ["DEADLINE_MINUTES"], message: "Not allowed with STAGE=prod" });
    }
  })
  // The defaults are applied after the check, so an explicit production override is still refused.
  .transform((env) => ({
    ...env,
    CALCOM_API_URL: env.CALCOM_API_URL ?? "https://api.cal.com",
    CALCOM_APP_URL: env.CALCOM_APP_URL ?? "https://app.cal.com",
  }));

export type Env = z.output<typeof schema>;

export function readEnv(source: NodeJS.ProcessEnv = process.env): Env {
  return schema.parse(source);
}
