import type { PayPage } from "../bookings/bookingPayments.ts";
import { bookingUidSchema } from "../db/bookings.ts";
import { connectionIdSchema } from "../db/connections.ts";
import { pickPageLanguage } from "../language.ts";
import { log } from "../log.ts";
import { renderPayPage } from "../pay/page.ts";
import { type AppContext, createRequestDeadline } from "./context.ts";

type Visit = "onReturn" | "onRetry";

/** The booker comes back from the MONEI page. */
export function showReturnPage(request: Request, ctx: AppContext, connectionId: string) {
  return answerVisit(request, ctx, { connectionId, visit: "onReturn" });
}

/** The "Try again" form. The router lets only our own page send it. */
export function retryPayment(request: Request, ctx: AppContext, connectionId: string) {
  return answerVisit(request, ctx, { connectionId, visit: "onRetry" });
}

async function answerVisit(
  request: Request,
  ctx: AppContext,
  { connectionId, visit }: { connectionId: string; visit: Visit },
) {
  const language = pickPageLanguage(request.headers.get("accept-language"));
  const uid = bookingUidSchema.safeParse(new URL(request.url).searchParams.get("uid")).data;
  if (uid === undefined || !connectionIdSchema.safeParse(connectionId).success) {
    return renderPayPage("unknown", language, { uid: "" });
  }

  let shown: PayPage;
  try {
    shown = await ctx.bookingPayments[visit](connectionId, uid, createRequestDeadline());
  } catch (error) {
    // The booker can have paid: they get a page, not the plain 500 of the entry.
    log("critical", "pay_page_failed", { connectionId, uid }, error);
    shown = { page: "unavailable" };
  }
  // A page as the answer to the form would make a new payment on each reload.
  if (shown.page === "booking" || (shown.page === "pay" && visit === "onRetry")) {
    return new Response(null, { status: 303, headers: { location: shown.url, "cache-control": "no-store" } });
  }
  return renderPayPage(shown.page, language, { uid, payUrl: "url" in shown ? shown.url : undefined });
}
