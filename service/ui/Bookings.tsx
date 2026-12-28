import { useState } from "react";
import { formatAmount } from "./amount.ts";
import type { BookingView, Mode } from "./api.ts";
import { Button, ListState, Panel } from "./parts.tsx";

const FIRST_SHOWN = 10;

function formatTime(time: number) {
  return new Date(time).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}

/** The texts of MONEI come with and without a full stop. */
function endSentence(text: string) {
  return /[.!?]$/.test(text) ? text : `${text}.`;
}

function describeState({ state, linkSentAt, isSendingLink, deadlineAt, isRefunding, failedRefunds }: BookingView) {
  switch (state) {
    case "pending":
      if (Date.now() >= deadlineAt) return "Not paid in time. We are declining it, unless it is confirmed already.";
      if (isSendingLink) return "We are sending the payment link to the booker. This can take a few minutes.";
      return linkSentAt === undefined
        ? "Payment link not sent."
        : `Waiting for the payment until ${formatTime(deadlineAt)}.`;
    case "paid":
      return "Paid. We are confirming it in Cal.com.";
    case "confirmed":
      return "Paid and confirmed.";
    case "confirmed_unpaid":
      return "Confirmed, but not paid.";
    case "closed_unpaid":
      return "Not paid. The booking was declined or cancelled.";
    case "cancelled_refunded":
      return isRefunding || failedRefunds.length > 0 ? "Cancelled." : "Cancelled and refunded.";
    case "cancelled_kept":
      return "Cancelled. No refund, by your refund rule.";
  }
}

/** What the merchant must do about a booking. */
function listProblems(booking: BookingView, mode?: Mode) {
  const { state, linkSentAt, isSendingLink, linkError, deadlineAt, payUrl, failedRefunds, start } = booking;
  const problems = failedRefunds.map(
    (paymentId) => `The refund of payment ${paymentId} failed. Refund it in the MONEI dashboard, if you did not do so yet.`,
  );
  if (state === "pending" && linkSentAt === undefined && !isSendingLink && Date.now() < deadlineAt) {
    const reason = linkError === undefined ? "" : ` MONEI says: ${endSentence(linkError)}`;
    const testHint =
      mode === "test" ? " In test mode, book with the email address of your MONEI account admin." : "";
    const advice = payUrl === undefined ? "" : " You can also send the payment page to the booker yourself.";
    problems.push(`The booker did not get the payment link.${reason}${testHint} We try again until the time to pay is over.${advice}`);
  }
  if (state === "confirmed_unpaid" && start > Date.now()) {
    problems.push("This booking was confirmed or moved before it was paid, so we keep it. If the booker pays you another way, you have nothing to do. Else send the booker a payment link from your MONEI dashboard, or cancel the booking in Cal.com. This page does not show that payment, and your refund rule does not apply to it. After a reschedule, Cal.com can ask you to confirm the new time.");
  }
  return problems;
}

function BookingItem({ booking, problems }: { booking: BookingView; problems: string[] }) {
  const [copied, setCopied] = useState<"copied" | "failed">();
  const { title, start, amount, currency, payUrl, isRefunding, state, linkSentAt, linkError } = booking;

  async function copyLink(url: string) {
    try {
      await navigator.clipboard.writeText(url);
      setCopied("copied");
    } catch {
      setCopied("failed");
    }
  }

  return (
    <li className="item">
      <div className="row">
        <div className="about">
          <p className="name">
            <strong>{title}</strong>
            <span>{formatTime(start)}</span>
            <span>{formatAmount(amount, currency)}</span>
          </p>
          <p>
            {describeState(booking)}
            {isRefunding && " A refund is on its way."}
          </p>
          {problems.map((problem) => (
            <p className="problem" key={problem}>
              {problem}
            </p>
          ))}
          {state === "closed_unpaid" && linkSentAt === undefined && linkError !== undefined && (
            <p className="hint">The payment link was not sent. MONEI said: {endSentence(linkError)}</p>
          )}
          <p role="status" className="hint">
            {copied === "copied" && "Link copied. Send it only to the booker."}
            {copied === "failed" && "We could not copy the link. Open the payment page and copy its address."}
          </p>
        </div>
        {payUrl !== undefined && (
          <div className="actions">
            <a href={payUrl} target="_blank" rel="noreferrer">
              Open payment page
            </a>
            <Button onClick={() => void copyLink(payUrl)}>Copy link</Button>
          </div>
        )}
      </div>
    </li>
  );
}

export function Bookings({
  bookings: { list, error, isLoading, reload },
  mode,
}: {
  bookings: { list?: BookingView[]; error?: string; isLoading: boolean; reload: () => Promise<unknown> };
  mode?: Mode;
}) {
  const [isAllShown, setIsAllShown] = useState(false);
  const entries = list?.map((booking) => ({ booking, problems: listProblems(booking, mode) })) ?? [];
  const urgent = entries.filter(({ problems }) => problems.length > 0);
  const others = entries.filter(({ problems }) => problems.length === 0);
  const shown = isAllShown ? others : others.slice(0, FIRST_SHOWN);

  return (
    <Panel
      title="Recent bookings"
      action={
        <Button isBusy={isLoading} onClick={() => void reload()}>
          Refresh
        </Button>
      }
    >
      <ListState name="bookings" error={error} isLoading={isLoading} isLoaded={list !== undefined} onReload={() => void reload()} />
      {list?.length === 0 && <p>No bookings with a payment yet.</p>}
      {urgent.length > 0 && (
        <div className="urgent">
          <h3>Needs your attention</h3>
          <ul className="list">
            {urgent.map(({ booking, problems }) => (
              <BookingItem key={booking.uid} booking={booking} problems={problems} />
            ))}
          </ul>
        </div>
      )}
      <ul className="list">
        {shown.map(({ booking }) => (
          <BookingItem key={booking.uid} booking={booking} problems={[]} />
        ))}
      </ul>
      {shown.length < others.length && (
        <div className="actions">
          <Button onClick={() => setIsAllShown(true)}>Show all {others.length} bookings</Button>
        </div>
      )}
    </Panel>
  );
}
