# MONEI for Cal.com

A connector that lets businesses take payments with [MONEI](https://monei.com) for their [Cal.com](https://cal.com) bookings.

This project is in development and is not available yet.

## End-to-end tests

The specs in `e2e/specs` run against a deployed connector, with a Cal.com test account and a MONEI account in test mode. They book, cancel and reschedule with the Cal.com API, and pay with a test card on the MONEI payment page in headless Chromium. Each spec makes its own event type and deletes it at the end.

1. Copy `e2e/.env.example` to `e2e/.env` and fill it in.
2. In a browser, sign in to the connector with the Cal.com test account, and use Connect with MONEI in **Test** mode. The specs do not do these two steps, and they never read a cookie.
3. Set `E2E_MERCHANT_COMMAND` to a program that works in that browser. It gets two arguments and prints one JSON value:
   - `read <path>`: a GET of this path of the app, with the session of the browser. It prints the body.
   - `run <expression>`: opens the settings page in a new tab and evaluates the JavaScript expression there. It prints `{"value": …}` with the result of its promise, or `{"error": "<message>"}`.
4. Run them from `e2e`:

```sh
pnpm exec playwright install chromium
pnpm exec playwright test --grep-invert "drift check|gets seats"
```

Without `--grep-invert`, the run takes over an hour, because the sweep looks for a changed event type only once an hour. The disconnect spec ends the connection, so it runs only with `E2E_DISCONNECT=1`: run it alone and last, then do step 2 again. It turns off every event type of the connection. The connector must have a `DEADLINE_MINUTES` of 15.

The session of the settings page ends after 12 hours. When the specs fail with `The merchant's browser did not finish the "read"`, open the connector in that browser and sign in with Cal.com again. The connection and its MONEI key stay.

A full run sends 9 payment links, all to `E2E_BOOKER_EMAIL`. The connector sends at most 100 a day.
