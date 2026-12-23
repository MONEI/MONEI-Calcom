import { type ReactNode, useCallback, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { api, ApiError, type ConnectionView, readMessage } from "./api.ts";
import { Bookings } from "./Bookings.tsx";
import { CalcomPanel, DisconnectReport, MoneiPanel, SignIn } from "./Connection.tsx";
import { EventTypes } from "./EventTypes.tsx";
import { useList, useRun } from "./hooks.ts";
import { Button, Panel } from "./parts.tsx";
import "./style.css";

function SignedOut({ notice }: { notice?: ReactNode }) {
  return (
    <>
      {notice !== undefined && (
        <div role="status" className="note">
          {notice}
        </div>
      )}
      <Panel title="Take payments for your Cal.com bookings">
        <ol className="steps">
          <li>Sign in with Cal.com.</li>
          <li>Connect your MONEI account.</li>
          <li>Choose the event types that take payments, and set their price.</li>
        </ol>
        <div className="actions">
          <SignIn label="Sign in with Cal.com" />
        </div>
      </Panel>
    </>
  );
}

function Dashboard({
  connection,
  onChanged,
  onSignedOut,
}: {
  connection: ConnectionView;
  onChanged: () => Promise<unknown>;
  onSignedOut: (notice?: ReactNode) => void;
}) {
  const endSession = () => onSignedOut("Your session has ended. Sign in again.");
  const { run, message, isBusy } = useRun(endSession);
  const eventTypes = useList(api.listEventTypes, endSession);
  const bookings = useList(api.listBookings, endSession);
  const hasAccess = connection.status === "active" && eventTypes.list?.calcom !== "needs_reconnect";
  const hasMoneiKey = connection.moneiKey !== "missing";
  const moneiPanel = <MoneiPanel connection={connection} isBusy={isBusy} run={run} onChanged={onChanged} />;

  return (
    <>
      <div className="messages">
        <p role="status" className={message && message.kind !== "failed" ? `note ${message.kind}` : undefined}>
          {message?.kind !== "failed" && message?.text}
        </p>
        <p role="alert" className={message?.kind === "failed" ? "note failed" : undefined}>
          {message?.kind === "failed" && message.text}
        </p>
      </div>
      {!hasAccess && (
        <div role="alert" className="note failed">
          <p>
            <strong>Our access to Cal.com has ended.</strong> Until you sign in again, we cannot confirm paid bookings,
            decline unpaid ones or see new cancels, and new bookings get no payment link. Before you refund a cancelled
            booking yourself, check your refund rule, and the payment in the MONEI dashboard.
          </p>
          <SignIn label="Sign in with Cal.com again" />
        </div>
      )}
      {connection.moneiKey === "refused" && (
        <p role="alert" className="note failed">
          <strong>MONEI refused your API key.</strong> We cannot take or refund payments. Connect MONEI again below.
        </p>
      )}
      {connection.moneiKey === "unknown" && (
        <p className="note">We could not check your MONEI API key right now. Nothing to do: reload the page later.</p>
      )}
      {connection.mode === "test" && (
        <p className="note">
          <strong>Test mode: no real money.</strong> MONEI sends the payment link only to the email address of your MONEI
          account admin. Book with that address to test.
        </p>
      )}
      {(!hasMoneiKey || connection.moneiKey === "refused") && moneiPanel}
      <EventTypes eventTypes={eventTypes} hasMoneiKey={hasMoneiKey} hasAccess={hasAccess} isBusy={isBusy} run={run} />
      <Bookings bookings={bookings} mode={connection.mode} />
      {hasMoneiKey && connection.moneiKey !== "refused" && moneiPanel}
      <CalcomPanel
        connection={connection}
        hasAccess={hasAccess}
        isBusy={isBusy}
        run={run}
        onSignedOut={() => onSignedOut("You are signed out. Your payments go on.")}
        onDisconnected={(result) => onSignedOut(<DisconnectReport result={result} />)}
      />
    </>
  );
}

type View =
  | { page: "loading" }
  | { page: "signedOut"; notice?: ReactNode }
  | { page: "failed"; error: string }
  | { page: "dashboard"; connection: ConnectionView };

function App() {
  const [view, setView] = useState<View>({ page: "loading" });

  const load = useCallback(async () => {
    try {
      setView({ page: "dashboard", connection: await api.getConnection() });
    } catch (error) {
      const isSignedOut = error instanceof ApiError && error.status === 401;
      setView(isSignedOut ? { page: "signedOut" } : { page: "failed", error: readMessage(error) });
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  return (
    <main className="layout">
      <h1>MONEI for Cal.com</h1>
      {view.page === "loading" && <p role="status">Loading…</p>}
      {view.page === "failed" && (
        <div role="alert" className="note failed">
          <p>{view.error}</p>
          <Button
            onClick={() => {
              setView({ page: "loading" });
              void load();
            }}
          >
            Try again
          </Button>
        </div>
      )}
      {view.page === "signedOut" && <SignedOut notice={view.notice} />}
      {view.page === "dashboard" && (
        <Dashboard
          key={view.connection.connectionId}
          connection={view.connection}
          onChanged={load}
          onSignedOut={(notice) => setView({ page: "signedOut", notice })}
        />
      )}
    </main>
  );
}

// The browser's back button, from MONEI or Cal.com, can show the page as it was when it was left.
window.addEventListener("pageshow", (event) => {
  if (event.persisted) window.location.reload();
});

const root = document.getElementById("root");
if (!root) throw new Error("Missing #root");
createRoot(root).render(<App />);
