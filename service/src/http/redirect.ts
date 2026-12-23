import { z } from "zod";
import { type ConnectKind, connectStateSchema } from "../db/connectStates.ts";
import type { AppContext } from "../handlers/context.ts";
import { buildNonceClearCookie, readNonceHash } from "./nonceCookie.ts";

const authorizationCode = z.string().min(1).max(2048);

type Attempt = NonNullable<Awaited<ReturnType<AppContext["connectStates"]["consume"]>>>;
type ConsumedRedirect =
  | { check: "invalid" | "expired" }
  | { attempt: Attempt; code: string | undefined; isDenied: boolean; clearCookie: string };

/**
 * An OAuth redirect back, authenticated by the state and this browser's nonce cookie. It uses the
 * state up. No `code`: the other side did not authorize the attempt.
 */
export async function consumeRedirect(
  request: Request,
  { connectStates }: Pick<AppContext, "connectStates">,
  kind: ConnectKind,
): Promise<ConsumedRedirect> {
  const params = new URL(request.url).searchParams;
  const state = connectStateSchema.safeParse(params.get("state")).data;
  if (!state) return { check: "invalid" };

  const nonceHash = readNonceHash(request.headers.get("cookie"), kind, state);
  const attempt = nonceHash ? await connectStates.consume(state, kind, nonceHash) : undefined;
  if (!attempt) return { check: "expired" };

  return {
    attempt,
    code: params.has("error") ? undefined : authorizationCode.safeParse(params.get("code")).data,
    isDenied: params.get("error") === "access_denied",
    clearCookie: buildNonceClearCookie(kind, state),
  };
}
