import { Connect, ConnectException, type ConnectResult } from "@monei-js/node-sdk";
import { attachMoneiKey } from "../connection/moneiKey.ts";
import { type Mode, modes } from "../db/connections.ts";
import type { Deadline } from "../deadline.ts";
import type { Env } from "../env.ts";
import type { AppContext } from "../handlers/context.ts";
import { log } from "../log.ts";
import {
  describeBrokerRefusal,
  describeConnectedKey,
  describeUnsavedKey,
  describeUnusedKey,
  possibleKeyHint,
} from "./messages.ts";
import type { ConnectOutcome } from "./page.ts";

// HTTP API stops a request at 30 s. The broker needs 9-15 s for a cold key create, and the key must
// still be checked and saved after the exchange.
const EXCHANGE_LIMIT_MS = 20_000;

/** The broker compares it with the registered callback as text, also on the exchange. */
export function buildRedirectUri(env: Env) {
  return `${env.PUBLIC_BASE_URL}/api/connect/callback`;
}

class ExchangeTimeout extends Error {}

/** `Connect.exchange` takes no abort signal; a late answer is dropped. */
async function exchangeWithin(limitMs: number, exchange: Promise<ConnectResult>) {
  exchange.catch(() => undefined);
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new ExchangeTimeout()), limitMs);
  });
  try {
    return await Promise.race([exchange, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

function readExchangeFailure(connectionId: string, error: unknown): ConnectOutcome {
  const code = error instanceof ConnectException ? error.code : undefined;
  log("warning", "connect_exchange_failed", { connectionId, code }, error);
  if (code === "invalid_grant") {
    return {
      state: "failed",
      status: 502,
      messages: ["The MONEI authorization code expired or was already used. Start Connect again."],
    };
  }
  // The broker refuses the account before it makes a key.
  if (code === "access_denied") {
    return {
      state: "failed",
      status: 502,
      messages: ["MONEI could not complete the authorization. Start Connect again."],
    };
  }
  // The broker may have made the key before the answer was lost, or make it after we stop waiting.
  return error instanceof ExchangeTimeout
    ? { state: "failed", status: 504, messages: ["MONEI did not answer in time. Start Connect again.", possibleKeyHint] }
    : {
        state: "failed",
        status: 502,
        messages: ["MONEI could not complete the authorization. Start Connect again.", possibleKeyHint],
      };
}

/**
 * Redeems the code and stores the key of the attempt's mode on the attempt's connection. The broker
 * has made its keys by then, so every outcome says which of them the merchant must revoke.
 */
export async function completeConnect(
  ctx: AppContext,
  attempt: { connectionId: string; mode: Mode; verifier: string },
  code: string,
  deadline: Deadline,
): Promise<ConnectOutcome> {
  const { connectionId, mode, verifier } = attempt;
  let offer: ConnectResult;
  try {
    offer = await exchangeWithin(
      EXCHANGE_LIMIT_MS,
      Connect.exchange(code, verifier, "calcom", buildRedirectUri(ctx.env), ctx.env.MONEI_CONNECT_URL),
    );
  } catch (error) {
    return readExchangeFailure(connectionId, error);
  }
  const describeUnusedKeys = (unusedModes: readonly Mode[]) =>
    unusedModes.flatMap((unused) => {
      const key = offer[unused];
      return key ? [describeUnusedKey(unused, key.apiKey)] : [];
    });
  const otherModes = modes.filter((other) => other !== mode);

  const offered = offer[mode];
  if (!offered) {
    return {
      state: "failed",
      status: 502,
      messages: [describeBrokerRefusal(mode, offer.errors?.[mode]), ...describeUnusedKeys(otherModes)],
    };
  }

  const moneiKey = offered.apiKey;
  let hasOlderKey: boolean;
  try {
    const attached = await attachMoneiKey(ctx, { connectionId, moneiKey, mode }, deadline);
    if (attached.refusal) {
      return {
        state: "refused",
        status: attached.refusal.status,
        messages: [attached.refusal.error, ...describeUnusedKeys(modes)],
      };
    }
    hasOlderKey = attached.hasOlderKey;
  } catch (error) {
    log("error", "connect_callback_failed", { connectionId }, error);
    return {
      state: "failed",
      status: 500,
      messages: [
        "Could not save the MONEI API key. Start Connect again.",
        describeUnsavedKey(mode, moneiKey),
        ...describeUnusedKeys(otherModes),
      ],
    };
  }
  return {
    state: "connected",
    status: 200,
    messages: [
      `Connected in ${mode} mode.`,
      describeConnectedKey(mode, moneiKey, { hasOlderKey }),
      ...describeUnusedKeys(otherModes),
    ],
  };
}
