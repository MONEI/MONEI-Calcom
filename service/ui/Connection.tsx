import { type SubmitEvent, useEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { api, type ConnectionView, type DisconnectResult, type Mode, signInUrl } from "./api.ts";
import type { Run } from "./hooks.ts";
import { Button, Panel } from "./parts.tsx";

async function openConnect(mode: Mode) {
  window.location.assign(await api.startConnect(mode));
  // The page is on its way out: a second click would start a second Connect.
  await new Promise(() => undefined);
}

function MoneiForm({ isBusy, run, onChanged }: { isBusy: boolean; run: Run; onChanged: () => Promise<unknown> }) {
  const [mode, setMode] = useState<Mode>();
  const [isPasting, setIsPasting] = useState(false);

  async function saveKey(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const moneiKey = String(new FormData(form).get("moneiKey")).trim();
    const outcome = await run(() => api.saveMoneiKey(moneiKey), {
      doing: "Checking the API key…",
      done: "The MONEI API key is saved.",
      after: onChanged,
    });
    if (outcome === "done") form.reset();
  }

  if (isPasting) {
    return (
      <form className="editor" onSubmit={(event) => void saveKey(event)} autoComplete="off">
        <label className="field">
          MONEI API key
          <input type="password" name="moneiKey" autoComplete="new-password" autoFocus required aria-describedby="key-hint" />
        </label>
        <p id="key-hint" className="hint">
          Find it in the MONEI dashboard: Settings → API Access. It starts with pk_live_ or pk_test_.
        </p>
        <div className="actions">
          <Button type="submit" look="primary" isBusy={isBusy}>
            Save key
          </Button>
          <Button onClick={() => setIsPasting(false)}>Use Connect with MONEI</Button>
        </div>
      </form>
    );
  }
  return (
    <form
      className="editor"
      onSubmit={(event) => {
        event.preventDefault();
        if (mode) void run(() => openConnect(mode), { doing: "Opening MONEI…" });
      }}
    >
      <fieldset>
        <legend>Mode</legend>
        <div className="choice column">
          <label>
            <input type="radio" name="mode" required checked={mode === "live"} onChange={() => setMode("live")} />
            Live: real payments
          </label>
          <label>
            <input type="radio" name="mode" required checked={mode === "test"} onChange={() => setMode("test")} />
            Test: no real money
          </label>
        </div>
      </fieldset>
      <div className="actions">
        <Button type="submit" look="primary" isBusy={isBusy}>
          Connect with MONEI
        </Button>
        <Button onClick={() => setIsPasting(true)}>Paste an API key</Button>
      </div>
    </form>
  );
}

export function MoneiPanel({
  connection,
  isBusy,
  run,
  onChanged,
}: {
  connection: ConnectionView;
  isBusy: boolean;
  run: Run;
  onChanged: () => Promise<unknown>;
}) {
  const form = <MoneiForm isBusy={isBusy} run={run} onChanged={onChanged} />;
  if (connection.moneiKey === "missing") {
    return (
      <Panel title="Connect MONEI">
        <p>MONEI takes the payments and pays them out to you. Connect your MONEI account to start.</p>
        {form}
      </Panel>
    );
  }
  return (
    <Panel title="MONEI account">
      <p>
        Connected in {connection.mode} mode · Account {connection.moneiAccountId}
      </p>
      {connection.moneiKey === "refused" ? (
        form
      ) : (
        <details>
          <summary>Change the mode, the account or the API key</summary>
          <p className="hint">
            Another account or mode is possible only when no booking or refund is open. Turn off payments for your event
            types, and wait until a few hours after the start of your last booking.
          </p>
          {form}
        </details>
      )}
    </Panel>
  );
}

function DisconnectQuestion({
  hasAccess,
  isBusy,
  onConfirm,
  onCancel,
}: {
  hasAccess: boolean;
  isBusy: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const question = useRef<HTMLDivElement>(null);
  useEffect(() => question.current?.focus(), []);
  return (
    <div
      ref={question}
      className="question"
      role="group"
      aria-labelledby="disconnect-title"
      tabIndex={-1}
      onKeyDown={(event) => {
        if (event.key === "Escape" && !isBusy) onCancel();
      }}
    >
      <h3 id="disconnect-title">Disconnect MONEI from Cal.com?</h3>
      {!hasAccess && (
        <p className="problem">
          We have no access to Cal.com, so we cannot put your event types back, answer waiting bookings or see new
          cancels. Sign in with Cal.com again first. Else you must answer the bookings yourself, and turn off “Requires
          confirmation” for each event type. Before you refund a cancelled booking, check your refund rule, and the
          payment in the MONEI dashboard.
        </p>
      )}
      <ul>
        <li>Event types: we put each one back as it was. New bookings are free, and MONEI does not ask for a payment.</li>
        <li>Bookings that wait for a payment: we confirm them when they are paid in time, and decline them when not. After a failed payment, the booker cannot try again. A booking that is confirmed already stays.</li>
        <li>Paid bookings: they stay, and your refund rule still applies when one is cancelled. The refund can then take up to a day.</li>
        {hasAccess && (
          <li>Our access to Cal.com: we keep it for 30 days, or longer while a booking or a refund is open. We need it to see cancels.</li>
        )}
        <li>MONEI API key: do not revoke it before your last paid booking is over. We need it for refunds.</li>
      </ul>
      <div className="actions">
        <Button look="danger" isBusy={isBusy} onClick={onConfirm}>
          Yes, disconnect
        </Button>
        <Button isBusy={isBusy} onClick={onCancel}>
          Cancel
        </Button>
      </div>
    </div>
  );
}

export function CalcomPanel({
  connection,
  hasAccess,
  isBusy,
  run,
  onSignedOut,
  onDisconnected,
}: {
  connection: ConnectionView;
  hasAccess: boolean;
  isBusy: boolean;
  run: Run;
  onSignedOut: () => void;
  onDisconnected: (result: DisconnectResult | undefined) => void;
}) {
  const [isAsking, setIsAsking] = useState(false);
  const askButton = useRef<HTMLButtonElement>(null);

  async function signOut() {
    if ((await run(api.signOut, { doing: "Signing out…" })) === "done") onSignedOut();
  }

  function disconnect() {
    void run(async () => onDisconnected(await api.disconnect()), {
      doing: "Disconnecting. This can take half a minute…",
    });
  }

  return (
    <Panel title="Cal.com account">
      <p>Signed in as {connection.calcomEmail}</p>
      {isAsking && (
        <DisconnectQuestion
          hasAccess={hasAccess}
          isBusy={isBusy}
          onConfirm={disconnect}
          onCancel={() => {
            // The button is hidden until then, and cannot take the focus.
            flushSync(() => setIsAsking(false));
            askButton.current?.focus();
          }}
        />
      )}
      <div className="actions" hidden={isAsking}>
        <Button isBusy={isBusy} onClick={() => void signOut()}>
          Sign out
        </Button>
        <Button ref={askButton} look="danger" isBusy={isBusy} onClick={() => setIsAsking(true)}>
          Disconnect
        </Button>
      </div>
    </Panel>
  );
}

function describeRestore(result: DisconnectResult | undefined) {
  if (!result) {
    return "We put your event types back. This takes a few minutes, or longer when there is a problem. Until then, a new booking can wait for your answer in Cal.com. After that, check in Cal.com that “Requires confirmation” is off where you do not want it.";
  }
  const names = result.unfinished.map((title) => `“${title}”`).join(", ");
  if (names === "") return "Your event types are back as they were.";
  return result.needsReconnect
    ? `We could not put these event types back, because our access to Cal.com has ended: ${names}. They still hold each new booking until you confirm it.`
    : `These event types are not back yet: ${names}. We go on with them. This takes a few minutes, or longer when there is a problem. Until then, a new booking can wait for your answer in Cal.com.`;
}

/** The last thing that the merchant reads from us: the session is over. No `result`: its answer got lost. */
export function DisconnectReport({ result }: { result?: DisconnectResult }) {
  return (
    <>
      <p>
        <strong>You are disconnected.</strong> {describeRestore(result)}
      </p>
      {result?.needsReconnect && (
        <p>
          Change each one in Cal.com yourself: turn off “Requires confirmation”, and delete the MONEI line from the
          description and the MONEI webhook. We also cannot confirm or decline your open bookings, or see new cancels:
          answer the open bookings yourself. Before you refund a cancelled one, check your refund rule, and the payment in
          the MONEI dashboard. You can also sign in with Cal.com again. This connects you again, so turn off each event
          type here and then press Disconnect once more.
        </p>
      )}
      <p>Do not revoke the MONEI API key before your last paid booking is over. We need it for refunds.</p>
    </>
  );
}

export function SignIn({ label }: { label: string }) {
  return (
    <a className="button" href={signInUrl}>
      {label}
    </a>
  );
}
