import { type AppContext, createRequestDeadline } from "../handlers/context.ts";
import { consumeRedirect } from "../http/redirect.ts";
import { type ConnectOutcome, renderConnectPage } from "./page.ts";
import { completeConnect } from "./service.ts";

/** The broker's redirect back. The SameSite=Strict session cookie does not come along, so the state names the connection. */
export async function receiveConnectCallback(request: Request, ctx: AppContext) {
  const deadline = createRequestDeadline();
  const render = (outcome: ConnectOutcome) => renderConnectPage(outcome, ctx.env.PUBLIC_BASE_URL);
  const redirect = await consumeRedirect(request, ctx, "monei");
  if ("check" in redirect && redirect.check === "invalid") {
    return render({ state: "refused", status: 400, messages: ["This Connect link is invalid."] });
  }
  const { connectionId, mode, verifier } = "attempt" in redirect ? redirect.attempt : {};
  if ("check" in redirect || !connectionId || !mode || !verifier) {
    return render({
      state: "refused",
      status: 403,
      messages: ["This Connect link is expired, already used, or belongs to another browser."],
    });
  }

  const { code, isDenied, clearCookie } = redirect;
  const response = render(
    code === undefined
      ? {
          state: "failed",
          status: 400,
          messages: [
            isDenied
              ? "Access was denied. Start Connect again to retry."
              : "MONEI could not authorize this connection. Start Connect again.",
          ],
        }
      : await completeConnect(ctx, { connectionId, mode, verifier }, code, deadline),
  );
  response.headers.append("set-cookie", clearCookie);
  return response;
}
