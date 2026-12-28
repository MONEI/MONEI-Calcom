import { type SubmitEvent, useRef, useState } from "react";
import { currencies, MAX_REFUND_HOURS, type PaymentMethod, paymentMethods } from "../src/eventTypes/options.ts";
import { formatAmount } from "./amount.ts";
import { api, type EventTypeList, type EventTypeSettings, type EventTypeView } from "./api.ts";
import type { Run } from "./hooks.ts";
import { Button, ListState, Panel } from "./parts.tsx";
import { readSettings, type SettingsProblem } from "./settings.ts";

const methodNames: Record<PaymentMethod, string> = {
  card: "Card",
  bizum: "Bizum",
  applePay: "Apple Pay",
  googlePay: "Google Pay",
};

type Payments = NonNullable<EventTypeView["payments"]>;

const badges: Record<Payments["status"], { label: string; look: string }> = {
  ok: { label: "On", look: "good" },
  enabling: { label: "Turning on", look: "waiting" },
  broken: { label: "On, needs attention", look: "bad" },
  restoring: { label: "Turning off", look: "waiting" },
  stopped: { label: "Turned off", look: "bad" },
};

function describeSettings({ amount, currency, refundHoursBefore, ...settings }: EventTypeSettings) {
  const names = paymentMethods.filter((method) => settings.paymentMethods.includes(method)).map((method) => methodNames[method]);
  const refund =
    refundHoursBefore === null
      ? "No refund after a cancellation"
      : refundHoursBefore === 0
        ? "Refund until the start"
        : `Refund until ${refundHoursBefore} ${refundHoursBefore === 1 ? "hour" : "hours"} before the start`;
  return [formatAmount(amount, currency), names.join(", "), refund].join(" · ");
}

/** What the merchant must know or do. */
function describeProblem({ status, reason }: Payments, { hasAccess }: { hasAccess: boolean }) {
  switch (status) {
    case "enabling":
      return hasAccess
        ? "The setup is not complete yet. We keep trying to finish it."
        : "The setup is not complete yet. Sign in with Cal.com again, so that we can finish it.";
    case "broken":
      return `${reason ?? "The MONEI settings are not complete."} New bookings can be confirmed without a payment. Check this event type in Cal.com, then open the settings here and save them again.`;
    case "restoring":
      return hasAccess
        ? "We put this event type back as it was. This takes a few minutes, or longer when there is a problem. Until then, a new booking can wait for your answer in Cal.com."
        : "We could not put this event type back. Sign in with Cal.com again, or turn off “Requires confirmation” for it in Cal.com.";
    case "stopped":
      return `We turned payments off. ${reason ?? ""} When a booking that you have already is cancelled, its refund can take up to a day.`;
    case "ok":
      return undefined;
  }
}

function SettingsForm({
  current,
  isBusy,
  onSave,
  onCancel,
}: {
  current?: EventTypeSettings;
  isBusy: boolean;
  onSave: (settings: EventTypeSettings) => void;
  onCancel: () => void;
}) {
  const [currency, setCurrency] = useState(current?.currency ?? "EUR");
  const [hasRefund, setHasRefund] = useState(current ? current.refundHoursBefore !== null : true);
  const [error, setError] = useState<SettingsProblem>();

  function submit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    const entered = readSettings(new FormData(event.currentTarget));
    setError("problem" in entered ? entered.problem : undefined);
    if ("settings" in entered) onSave(entered.settings);
  }

  return (
    <form
      className="editor"
      onSubmit={submit}
      onKeyDown={(event) => {
        if (event.key === "Escape") onCancel();
      }}
    >
      <div className="fields">
        <label className="field">
          Price
          <input
            name="amount"
            inputMode="decimal"
            autoComplete="off"
            autoFocus
            required
            defaultValue={current && (current.amount / 100).toFixed(2)}
            aria-invalid={error?.field === "amount" || undefined}
          />
        </label>
        <label className="field">
          Currency
          <select name="currency" value={currency} onChange={(event) => setCurrency(event.currentTarget.value)}>
            {currencies.map((code) => (
              <option key={code}>{code}</option>
            ))}
          </select>
        </label>
      </div>
      <fieldset>
        <legend>Payment methods</legend>
        <div className="choice">
          {paymentMethods.map((method) => {
            const isOffered = method !== "bizum" || currency === "EUR";
            return (
              <label key={method}>
                <input
                  type="checkbox"
                  name="method"
                  value={method}
                  disabled={!isOffered}
                  defaultChecked={current?.paymentMethods.includes(method) ?? true}
                />
                {methodNames[method]}
                {!isOffered && " (EUR only)"}
              </label>
            );
          })}
        </div>
      </fieldset>
      <fieldset>
        <legend>When the booking is cancelled</legend>
        <div className="choice column">
          <label>
            <input type="radio" name="refund" value="hours" checked={hasRefund} onChange={() => setHasRefund(true)} />
            Refund until
            <input
              type="number"
              name="hours"
              min={0}
              max={MAX_REFUND_HOURS}
              step={1}
              required
              disabled={!hasRefund}
              defaultValue={current?.refundHoursBefore ?? 24}
              aria-label="Hours before the start"
            />
            hours before the start
          </label>
          <label>
            <input type="radio" name="refund" value="none" checked={!hasRefund} onChange={() => setHasRefund(false)} />
            No refund
          </label>
        </div>
      </fieldset>
      {current && <p className="hint">New settings are for new bookings. Earlier bookings keep their price and refund rule.</p>}
      {error && (
        <p role="alert" className="problem">
          {error.text}
        </p>
      )}
      <div className="actions">
        <Button type="submit" look="primary" isBusy={isBusy}>
          {current ? "Save" : "Turn on payments"}
        </Button>
        <Button onClick={onCancel}>Cancel</Button>
      </div>
    </form>
  );
}

function EventTypeItem({
  eventType,
  canTurnOn,
  hasAccess,
  isBusy,
  run,
  onReload,
}: {
  eventType: EventTypeView;
  canTurnOn: boolean;
  hasAccess: boolean;
  isBusy: boolean;
  run: Run;
  onReload: () => Promise<unknown>;
}) {
  const { id, title, unavailable, payments } = eventType;
  const [isEditing, setIsEditing] = useState(false);
  const item = useRef<HTMLLIElement>(null);
  const isOn = payments?.status === "ok" || payments?.status === "broken" || payments?.status === "enabling";
  const canEdit = isOn ? hasAccess : canTurnOn && unavailable === undefined;
  const problem = payments && describeProblem(payments, { hasAccess });
  // A stopped event type says the same reason already.
  const isUnavailableShown = unavailable !== undefined && !(payments?.reason === unavailable);

  /** The buttons change with the state, so the item takes the focus of the one that is gone. */
  function closeEditor() {
    setIsEditing(false);
    item.current?.focus();
  }

  async function save(settings: EventTypeSettings) {
    const outcome = await run(() => api.enableEventType(id, settings), {
      doing: isOn ? `Saving “${title}”…` : `Turning on payments for “${title}”…`,
      done: isOn ? `“${title}” is saved.` : `Payments are on for “${title}”.`,
      after: onReload,
    });
    if (outcome === "done") closeEditor();
  }

  async function turnOff() {
    await run(() => api.disableEventType(id), {
      doing: `Turning off payments for “${title}”…`,
      done: `Payments are off for “${title}”. Bookings that you have already go on as before. When one is cancelled, its refund can now take up to a day.`,
      after: onReload,
    });
    item.current?.focus();
  }

  return (
    <li ref={item} tabIndex={-1} aria-label={title} className={unavailable && !payments ? "item muted" : "item"}>
      <div className="row">
        <div className="about">
          <p className="name">
            <strong>{title}</strong>
            {payments && <span className={`badge ${badges[payments.status].look}`}>{badges[payments.status].label}</span>}
          </p>
          {isOn && <p>{describeSettings(payments)}</p>}
          {problem !== undefined && (
            <p className={payments?.status === "broken" || payments?.status === "stopped" ? "problem" : "hint"}>{problem}</p>
          )}
          {isUnavailableShown && <p className="hint">{unavailable}</p>}
        </div>
        {!isEditing && (
          <div className="actions">
            {canEdit && (
              <Button isBusy={isBusy} onClick={() => setIsEditing(true)}>
                {isOn ? "Settings" : "Turn on payments"}
              </Button>
            )}
            {isOn && (
              <Button isBusy={isBusy} onClick={() => void turnOff()}>
                Turn off
              </Button>
            )}
            {payments?.status === "stopped" && (
              <Button
                isBusy={isBusy}
                onClick={() => void run(() => api.disableEventType(id), { doing: "Removing the message…", after: onReload })}
              >
                Dismiss
              </Button>
            )}
          </div>
        )}
      </div>
      {isEditing && (
        <SettingsForm
          current={isOn ? payments : undefined}
          isBusy={isBusy}
          onSave={(settings) => void save(settings)}
          onCancel={closeEditor}
        />
      )}
    </li>
  );
}

export function EventTypes({
  eventTypes: { list, error, isLoading, reload },
  hasMoneiKey,
  hasAccess,
  isBusy,
  run,
}: {
  eventTypes: { list?: EventTypeList; error?: string; isLoading: boolean; reload: () => Promise<unknown> };
  hasMoneiKey: boolean;
  /** Whether Cal.com still lets us change the event types. */
  hasAccess: boolean;
  isBusy: boolean;
  run: Run;
}) {
  const isCalcomDown = list?.calcom === "unavailable";
  return (
    <Panel
      title="Event types"
      action={
        <Button isBusy={isLoading} onClick={() => void reload()}>
          Refresh
        </Button>
      }
    >
      <p>
        When payments are on, a new booking holds its time and waits. MONEI sends the booker a payment link by email. We
        confirm the booking when it is paid. The booker must pay within 2 hours, or by the start of the booking when that
        is sooner. After that, we decline an unpaid booking.
      </p>
      <p>
        To accept a booking without an online payment, for example for cash, confirm it in Cal.com before the time to pay
        ends. It then stays confirmed. The booker can still pay online until that time ends. If the booker moves it to
        another time before then, confirm it again. A booking that you move yourself also stays confirmed, even when
        nobody pays.
      </p>
      {!hasMoneiKey && <p className="note">Connect MONEI first. Then you can turn on payments.</p>}
      <ListState name="event types" error={error} isLoading={isLoading} isLoaded={list !== undefined} onReload={() => void reload()} />
      {isCalcomDown && (
        <p role="alert" className="note failed">
          Cal.com does not answer right now. We show only the event types with payments. Press Refresh in a few minutes.
        </p>
      )}
      {list?.eventTypes.length === 0 && (
        <p>
          {list.calcom === "ok"
            ? "You have no event types yet. Create one in Cal.com, then press Refresh."
            : "No event type takes payments."}
        </p>
      )}
      <ul className="list">
        {list?.eventTypes.map((eventType) => (
          <EventTypeItem
            key={eventType.id}
            eventType={eventType}
            canTurnOn={hasMoneiKey && hasAccess && !isCalcomDown}
            hasAccess={hasAccess}
            isBusy={isBusy}
            run={run}
            onReload={reload}
          />
        ))}
      </ul>
    </Panel>
  );
}
