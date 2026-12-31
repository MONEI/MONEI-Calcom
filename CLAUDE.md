# CLAUDE.md

A MONEI-hosted connector that charges for Cal.com bookings: one Lambda API, one sweep, one DynamoDB table, and a settings page on S3 and CloudFront. The terms are in [CONTEXT.md](CONTEXT.md). Set-up and release steps are in [CONTRIBUTING.md](CONTRIBUTING.md). The plan and its state matrix are in `docs/plans/`.

This repo is public. Never write a secret, an email address, a person's name, an account id or a detail of a private MONEI repo into it, also not in a commit message.

## Commands

Run them from the repo root. The containers supply Node.js and pnpm; pnpm on the host can strip `node_modules`.

- `make lint`, `make typecheck`, `make test`
- One test file: see CONTRIBUTING.md › Develop and test. Integration tests use the `dynamodb-test` database, never `dynamodb-local`.
- After a change in `service/ui`: `docker compose --profile dev exec app pnpm build:ui`, then reload the page.

## Deployed functions

| Function | Routes | Timeout | Reads from SSM |
| --- | --- | --- | --- |
| `http` | `/api/*` | 29 s, with a 25 s request budget (15 s for the Cal.com webhook) | the encryption key, the Cal.com client secret |
| `sweep` | every 5 minutes | 240 s, with a 200 s budget | the encryption key, the Cal.com client secret |

- `/api/callbacks/*` and `/api/pay/*` are routes of their own, because they are throttled. A new public route that costs money needs the same.
- A new function needs a role and a `critical` metric filter in `serverless.yml`. A new variable needs `env.ts`, `serverless.yml`, and `buildspec.yml` when it comes from SSM.
- A deploy without `ALARM_TOPIC_ARN` fails on purpose.

## Rules for the table

- **Work goes through `connections.commitWork`.** That is every write of a `BK#` or `PAY#` row that changes its state or its work, every unlocked mark on one, and every write of an `ET#` row whose setup or restore is open. It moves `keySeq`, so that a key change or a purge cannot cross new work.
- A key change and a purge read `connections.readOpenRows` first. They write only over the `keySeq` that it returned.
- Lists and open-row checks query the connection's partition with a consistent read and all pages. The `due`, `check` and `conns` indexes lag: only the sweep reads them, and it reads each row again under its lock.
- `db/due.ts` has the index keys (`buildDueKeys`, `buildCheckKeys`), the back-off (`computeRetryTime`) and the lists (`createWorkLists`). Do not build a second one.
- A row in an index has work. A row with no work left leaves both indexes, else it takes one of the 20 places of each sweep for good.
- What belongs together goes in one `commitWork`: a booking's state, its payment row and the mail counters. A lock holder's write is conditional on the state, the `markSeq` and the `paymentId` that it read. When the condition fails, it leaves the row due and does not repeat the write. The exception is `buildPaymentChange`, which checks only the state and the `paymentId`: a new payment and `linkSentAt` are stored also after a mark, else each webhook would drop a good payment or send a second mail. The row stays due, so the mark is still read.
- A row that could not advance goes through `buildFailedTry`: it counts the try and says when the alert of a stuck row is due. Every other save clears the tries (`noTries`).
- An optional value is absent, never null: `refundHoursBefore` absent means that a cancel is never refunded, and 0 means until the start.
- The indexes are declared twice, in `service/src/db/table.ts` and `service/serverless.yml`. Change both.

## Locks

`locks.runWithLock(connectionId, key, run)` never waits: it returns `"held"`. The lease is 30 s, so a locked run has one `Deadline` of at most 25 s for all its calls.

| Key | Covers |
| --- | --- |
| `tokens` | a token refresh |
| `et#<eventTypeId>` | enable, disable and the sweep's work on one event type |
| `chain#<chainId>` | every change of a booking or a payment of one chain, so the old and the new uid of a move share it |

Work on a chain or an event type goes through `runOnConnection` (`connection/lockedRun.ts`): it reads the connection again under the lock, before a decision or a call with its tokens or key. The caller's copy can be minutes old: a sign-in, a disconnect or a purge can come between. When it is gone or has `purgingAt`, do nothing. A disconnect can also come during the run: `stop` reads the connection once more for `releasedAt`.

Read a booking under its chain lock with `bookings.findLive`, not `bookings.get`: the chain can have moved on while the caller waited, and a uid in a mail or on a replaced payment can be an old one.

## Cal.com and MONEI calls

- Open Cal.com for a connection only with `ctx.openCalcomFor(connection, deadline)`: it refreshes and stores the tokens.
- Open MONEI with a stored key only with `ctx.openMoneiFor({ moneiKey }, deadline)`. A key that is not stored yet goes through `attachMoneiKey`, which checks it first.
- Connect with MONEI always makes a key, also when we then refuse it, and we cannot revoke it. Each outcome of `completeConnect` names the key that the merchant must revoke.
- A refresh token works once. Do not shorten the time cap of a refresh, and do not start one without time to read its answer.
- `CalcomError.kind` decides what a caller does. `reconnect` comes from an `invalid_grant`, or from a connection that is marked or gone already. An `invalid_grant` on a stored refresh token sets `needs_reconnect`; one on the code exchange of a sign-in marks no connection.
- Read a booking, a payment or an event type that a row knows only through `readKnown` (`missing.ts`), the one rule for a 404: a failed read like any other, until an hour passed with no read that finds the thing. Only then is it gone. Pass its error on, so that the row is stored and tried again, and do not add another check for a 404. Without a row (a webhook, a walk) the 404 is thrown, so that somebody asks again.
- A `retryable` failure says nothing about the result: the call may have worked. Leave the row open and let the sweep finish. Undo only after a refusal.
- A refusal never turns payments off for an event type that is on: every later booking would be free. A refused repair makes the type `broken` and is a failed try, so a type that stays `broken` raises the alarm. A refused change of the settings leaves the row as it was, and the next sweep repairs the type.
- An amount is in hundredths, and only two-decimal currencies are accepted. The price line and the payment must show one price: a change of the settings saves them only when Cal.com shows the new price line.

## Money

`bookings/bookingPayments.ts` follows the state matrix of the plan. Its rules:

- Read the payment before the booking, and act on neither from a payload. A paid booking is never closed or declined.
- "Try again" makes a payment only after the current one ended, and at most 10 for a chain (`paymentCount`). Decide with `buildPage` after the last read, right before the create.
- End a payment before a decline. When MONEI refuses the cancel, read it again: the booker can have paid. Then read each replaced payment that still has work (`findLatePayment`): a paid one pays for the booking, and one that is in progress, or whose read failed, stops the decline until the next try. One that is gone does not.
- Read a payment before each refund, and refund only what is left. A refund that got no answer may have worked.
- A payment that ends unpaid, or is replaced, keeps one last read. A late success is paid back, unless the booking still waits for its money: then it pays for it. After a disconnect, the last read is given up with only a warning when MONEI refuses the key 5 times in a row (`keyRefusals`). This never ends a payment with a callback or in progress, a refund that is owed, or a payment whose booking still waits for its money.
- A cancel time comes only from a booking that Cal.com shows as cancelled (`computeCancelTime`), never from a 404. The arrival of a cancel webhook counts for that time also when the read right after it shows no cancel. One more read comes an hour after the webhook, and a read from then on that shows no cancel ends it (`findUnseenCancel`).
- A booking that is gone ends as if it was cancelled. Only a `confirmed` one is refunded just for a recorded cancel in time; else it stays in `check` until its start, and a person decides (`keepGone`). A payment that is gone raises the alarm when its money was not decided about.
- A row whose booking, or the one that came after it, cannot be read ends 7 days after its start (`endUnread`), so that the purge can run. The hour after a 404 of either one comes first. When only the one that came after it cannot be read, the end logs `booking_not_checked`, once. One with money that we may owe does not end (`mayOweRefund`): a `paid` booking, a `confirmed` one with a recorded cancel or whose confirm we still owe (`isConfirmOwed`), and a payment in `refunding` stay open.
- MONEI must refuse a refund three times in a row before it is `refund_failed` (`refusals`). A 401, 403, 408, 409, 429, 5xx or no answer is no refusal, and starts the count again.
- An accepted booking that nobody paid ends in `saveAcceptedUnpaid`, and only there.
- A payment covers only bookings of the same event type and host. Ask `coversBooking` (`decide.ts`) before a chain goes on to another uid, with the new booking as Cal.com shows it, and do not add a second check. When it says no, the old booking ends like a cancelled one (`endBeforeNext`), and the new one is claimed like every new booking.
- A move is one transaction: the old row, the new row and `PAY#.uid`. `readBooking` reads the new booking (`run.next`) before it. Confirm or decline the new uid only after it.
- A moved `confirmed` row has `isConfirmOwed` until a read shows the new booking as accepted.
- A move never makes a new payment, and never widens the deadline or the refund cutoff (`computeTerms`).
- A booking made after the merchant turned payments off (`releasedAt`, `disconnectedAt`) is never ours: no link and no decline. When we cannot tell, leave it to the merchant. So a scan leaves out what was made after it began: the merchant can disconnect while it reads. A booking that has a row keeps its rules.
- A scan or a restore is done only when each waiting booking of ours has a row. A claim that only made an earlier row due says `isLeft`, and the next run looks again. A booking that is not ours never holds one up.
- A rescheduled booking starts a chain of its own only when no earlier row can move to it (`bookings/claims.ts`). A confirmed or a kept payment pays for the next booking only when MONEI still reads it as paid.

## Public routes

The webhook, the callback and the booker's pages have no session.

- Check the format of each id (`connectionIdSchema`, `bookingUidSchema`, `paymentIdSchema`) before a read.
- A webhook is trusted by its signature, a callback by the payment that we read with our key, and "Try again" by its `Origin`. The page with that form needs `referrer-policy: same-origin`, else browsers send `Origin: null`.
- Answer a form with a redirect when it made a payment. A booker reads no error text from outside, and never that a payment failed.
- A new route that moves money goes in `moneyRoutes` (`log.ts`).

## Settings page

`service/ui` calls the routes behind `requireSession`; each write is also behind `requireSameOrigin`. The sign-out needs no session.

- Titles and texts from Cal.com are hostile: render them as text only. The CSP (`serveConfigUi.ts` and `serverless.yml`) blocks inline scripts and native form posts, so the page sends with `fetch`.
- Send a change only through `run` (`ui/hooks.ts`): it stops a second click, and runs `after`, which loads the list again, also after a failure.
- No route returns a key, a token or booker data to the page.
- A disconnect ends the session, so its answer must have all that the merchant still needs to know.

## Logs

- `critical` raises the alarm. A failed Cal.com or MONEI call on one row is a `warning`, because the row is tried again; the alert of a stuck row reports one that did not advance for an hour. A failed scan is a `warning` too, and `connection/stalled.ts` reports a connection without a complete scan for 3 hours. Every other failure of the sweep is `critical`.
- Log a `critical` before the write that saves the state, ends the work or stores that the alarm was raised, never after it. A Lambda can stop between the two: an alarm that comes twice is fine, one that never comes is not.
- Log a failure of work that is tried again with `logFailure` (`failures.ts`), and an alert about a whole connection with `raiseAlert` (`connection/alerts.ts`).
- Do not add an alarm for one more case before you check that the rule for stuck rows (plan › Alarms) does not cover it. A short outage must raise none.
- Log ids and route patterns only: never a raw path, a body, a header or an error message from outside. One exception: the message of a MONEI 400, because it names the refused rule and field, not the value.

## Tests

Tests cross a module's interface and mock only the edges: HTTP with `nock`, the clock, the AWS client. Expected values are literals. Each test catches a bug that no other test catches.
