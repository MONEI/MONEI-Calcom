import type { Mode } from "../db/connections.ts";

const brokerRefusals = new Map([
  ["not_approved", "Live keys are available after MONEI approves your account."],
  ["master_disallowed", "The main account does not allow this connection."],
  ["no_test_account", "This MONEI account has no test account."],
  ["ineligible", "This MONEI account is ineligible to connect."],
  ["blocked", "This MONEI account is blocked. Contact MONEI support."],
  [
    "cap",
    "This MONEI account has too many API keys. Revoke the ones that you do not use in MONEI (Settings → API Access), then start Connect again.",
  ],
  ["temporarily_unavailable", "MONEI Connect is temporarily unavailable. Try again later."],
]);

/** The text for a mode the broker refused; an unknown code is never shown. */
export function describeBrokerRefusal(mode: Mode, code: string | undefined) {
  const label = mode === "live" ? "Live" : "Test";
  const reason = (code && brokerRefusals.get(code)) ?? "MONEI could not complete the connection. Start Connect again.";
  return `${label}: ${reason}`;
}

/** A key as the MONEI dashboard lists it. Several connections can have a "Cal.com" key of one account. */
function maskKey(mode: Mode, apiKey: string) {
  return `mk_${mode}_…${apiKey.slice(-4)}`;
}

// The broker only adds keys, and 20 active keys block every Connect integration of the account.
export function describeUnusedKey(mode: Mode, apiKey: string) {
  return `MONEI created the "Cal.com" API key ${maskKey(mode, apiKey)}, and this connection does not use it. Revoke it in MONEI (Settings → API Access).`;
}

/** For a failed save: the key can be stored all the same, so it is unused only after a new Connect. */
export function describeUnsavedKey(mode: Mode, apiKey: string) {
  return `After you connect, revoke the "Cal.com" API key ${maskKey(mode, apiKey)} in MONEI (Settings → API Access).`;
}

/** "If it had one", as the replaced key can be a pasted one with another name. */
export function describeConnectedKey(mode: Mode, apiKey: string, { hasOlderKey }: { hasOlderKey: boolean }) {
  const connected = `This connection now uses the "Cal.com" API key ${maskKey(mode, apiKey)}.`;
  if (!hasOlderKey) return connected;
  return `${connected} Revoke its older "Cal.com" key, if it had one, in MONEI (Settings → API Access).`;
}

export const possibleKeyHint =
  'MONEI can have created a "Cal.com" API key that no connection uses. If you find one in MONEI (Settings → API Access), revoke it.';
