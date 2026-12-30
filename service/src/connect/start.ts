import { Connect } from "@monei-js/node-sdk";
import { z } from "zod";
import { type Connection, modes } from "../db/connections.ts";
import type { AppContext } from "../handlers/context.ts";
import { createNonce } from "../http/nonceCookie.ts";
import { fail, readBody, respondJson } from "../http/respond.ts";
import { buildRedirectUri } from "./service.ts";

const startInput = z.strictObject({ mode: z.enum(modes) });

/** Starts Connect with MONEI for the session's connection. Returns the broker URL to navigate to. */
export async function startConnect(request: Request, ctx: AppContext, { connectionId }: Connection) {
  const input = await readBody(request, startInput);
  if (!input) return fail(400, "Choose Live or Test.");

  const { url, state, verifier } = Connect.start(
    "calcom",
    buildRedirectUri(ctx.env),
    ctx.env.MONEI_CONNECT_URL,
    { mode: input.mode },
  );
  const { nonceHash, cookie } = createNonce("monei", state);
  await ctx.connectStates.create(state, { kind: "monei", nonceHash, mode: input.mode, verifier, connectionId });
  return respondJson({ url }, 200, { "set-cookie": cookie });
}
