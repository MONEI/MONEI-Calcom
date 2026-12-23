import { setTimeout as sleep } from "node:timers/promises";
import type { createSecrets } from "../crypto/secrets.ts";
import type { Connection, createConnections } from "../db/connections.ts";
import type { createLocks } from "../db/locks.ts";
import type { Deadline } from "../deadline.ts";
import type { Env } from "../env.ts";
import { createCalcomClient, createCalcomOauth } from "./client.ts";
import { CalcomError } from "./errors.ts";
import type { CalcomTokens } from "./schemas.ts";

const HELD_WAIT_MS = 1_000;
// A refresh starts only with time to read a slow answer: one that the deadline cuts off is lost.
const REFRESH_MIN_MS = 9_000;

type AccessToken = Pick<CalcomTokens, "accessToken">;

async function requestNewPair(oauth: ReturnType<typeof createCalcomOauth>, refreshToken: string) {
  try {
    return await oauth.refreshTokens(refreshToken);
  } catch (error) {
    if (error instanceof CalcomError && error.kind === "reconnect") return "grant_ended" as const;
    throw error;
  }
}

/** Cal.com calls with our OAuth client, and with the stored tokens of a connection. */
export function createCalcomAccess({
  env,
  secrets,
  connections,
  locks,
}: {
  env: Env;
  secrets: ReturnType<typeof createSecrets>;
  connections: ReturnType<typeof createConnections>;
  locks: ReturnType<typeof createLocks>;
}) {
  async function openCalcomOauth(deadline: Deadline) {
    return createCalcomOauth({
      baseUrl: env.CALCOM_API_URL,
      clientId: env.CALCOM_CLIENT_ID,
      clientSecret: await secrets.getCalcomClientSecret(),
      deadline,
    });
  }

  async function readAccessToken({ accessToken }: AccessToken): Promise<AccessToken> {
    return { accessToken: await secrets.decrypt(accessToken) };
  }

  /** Runs under the token lock. */
  async function refreshStoredTokens(connectionId: string, usedVersion: number, deadline: Deadline) {
    const stored = await connections.get(connectionId);
    if (!stored || stored.status === "needs_reconnect") throw new CalcomError({ kind: "reconnect" });
    // Another worker refreshed between the caller's 401 and this lock.
    if (stored.tokensVersion !== usedVersion) return readAccessToken(stored);

    const oauth = await openCalcomOauth(deadline);
    const refreshToken = await secrets.decrypt(stored.refreshToken);
    if (deadline.remainingMs < REFRESH_MIN_MS) throw new CalcomError({ kind: "retryable" });

    const result = await requestNewPair(oauth, refreshToken);
    const isGrantEnded = result === "grant_ended";
    const written = await connections.saveRefresh(
      connectionId,
      usedVersion,
      isGrantEnded
        ? result
        : {
            accessToken: await secrets.encrypt(result.accessToken),
            refreshToken: await secrets.encrypt(result.refreshToken),
          },
    );
    if (written === "written") {
      if (isGrantEnded) throw new CalcomError({ kind: "reconnect" });
      return result;
    }

    // A sign-in replaced the pair during the call: its tokens are the current ones.
    const replaced = await connections.get(connectionId);
    if (!replaced) throw new CalcomError({ kind: "reconnect" });
    return readAccessToken(replaced);
  }

  /**
   * A new access token for a connection whose pair of `usedVersion` got a 401. One worker refreshes;
   * the others use its result. Only an ended grant throws `reconnect` and marks the connection.
   */
  async function refreshTokens(connectionId: string, usedVersion: number, deadline: Deadline): Promise<AccessToken> {
    const outcome = await locks.runWithLock(connectionId, "tokens", () =>
      refreshStoredTokens(connectionId, usedVersion, deadline),
    );
    if (outcome !== "held") return outcome.value;

    await sleep(HELD_WAIT_MS);
    const stored = await connections.get(connectionId);
    if (!stored || stored.tokensVersion === usedVersion) throw new CalcomError({ kind: "retryable" });
    return readAccessToken(stored);
  }

  return {
    openCalcomOauth,
    /** With the connection's stored (encrypted) tokens; a 401 refreshes and stores them. */
    openCalcomFor: async (
      { connectionId, accessToken, tokensVersion }: Pick<Connection, "connectionId" | "accessToken" | "tokensVersion">,
      deadline: Deadline,
    ) =>
      createCalcomClient({
        baseUrl: env.CALCOM_API_URL,
        tokens: await readAccessToken({ accessToken }),
        deadline,
        refreshTokens: () => refreshTokens(connectionId, tokensVersion, deadline),
      }),
  };
}
