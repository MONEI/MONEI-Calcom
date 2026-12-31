# Cal.com payment connector

This repo is public. Internal details (accounts, file locations in private repos, evidence) are kept internally and are not written here.

## Overview
- A MONEI-hosted connector at `calcom.monei.com`. A business can charge for its Cal.com bookings with MONEI: Bizum, cards, Apple Pay and Google Pay.
- Cal.com adds third-party apps to its App Store only as link listings. Our integration runs on our side through our own Cal.com OAuth client, and the App Store card links to our setup guide (Cal.com support, 2026-12-21). The draft built inside Cal.diy is dropped.
- How it fits:
  - A copy of MONEI-Holded's structure: Lambda, one DynamoDB table, the SSM encryption key, Connect with MONEI, the `critical` log alarm.
  - A new Connect client `calcom`, registered in the MONEI services, the dashboard and `monei-node-sdk`.
  - The docs page https://docs.monei.com/bookings/cal-com is rewritten for the connector.

## Context (from discovery)
- **Template:** the public repo MONEI/MONEI-Holded.
  - `service/src`:
    - `connect/` (`start.ts`, `callback.ts`, `service.ts`)
    - `crypto/`
    - `db/`:
      - `table.ts` (indexes `conns`, `due`, `approved`)
      - `locks.ts` (`runWithLock(connectionId, key, run)` returns `"held" | {value}` and never waits, :54-68)
      - `conflicts.ts`
      - `connections.ts` (`Mode`, `connectionIdSchema`, `RETENTION_MS`, `MAX_RETENTION_MS`, `moneiAccountId` :100; `disconnect` deletes the account guard :286-305)
      - `connectStates.ts` (fields `mode`, `verifier`, `nonceHash`, `holdedKey`|`connectionId`, key `STATE#<state>`, :9-18)
      - `payments.ts`
    - `connection/` (`create.ts`, `holdedChecks.ts`, `health.ts`)
    - `handlers/`:
      - `context.ts`, `session.ts` (`requireSession`; imports `connection/holdedChecks.ts`)
      - `connection.ts` (imports `connection/create.ts`, `holded/*`)
      - `moneiCallback.ts`: unlocked marker first, then the lock (:65-79)
      - `sweep.ts`: imports `booking/book.ts` and `connection/health.ts`; 20 due rows per connection (:8)
    - `http/` (`respond.ts`, `writeGuard.ts`)
    - `monei/`:
      - `client.ts`: `createPayment`, `getPayment`, `findPayment`, `cancelPayment`, `getAllowed`; no refund
      - `credentials.ts`: `verifyMoneiKey` returns the account id, :19
    - `entries/` (`router.ts` with no health route, `lambda.ts`, `node.ts`)
    - `session.ts`, `deadline.ts`, `log.ts` (logs route patterns, never raw paths)
    - `http/respond.ts`, `log.ts` and `money.ts` are Holded-specific (they import `holded/schemas.ts` or parse Holded amounts)
  - `service/serverless.yml`:
    - functions `http` (`ANY /api/{proxy+}`, `POST /api/callbacks/{proxy+}`), `connect` (`ANY /api/connect/{proxy+}`, `timeout: 40`, `MONEI_CONNECT_URL`, :69-73) and `sweep` (`timeout: 600`, `rate(15 minutes)`)
    - CloudFront sends `/api/*` to the API and everything else to the UI S3 bucket
    - three `Critical` metric filters (one per log group), one alarm (:272-335)
  - `buildspec.yml:33-37` exports `APP_CERTIFICATE_ARN` and `ALARM_TOPIC_ARN`.
  - Holded's finished plan `MONEI-Holded/docs/plans/completed/20261210-holded-connector-rewrite.md`: its Preconditions rule is reused.
- **Connect client registration:** `calcom` is registered as a Connect client in the MONEI services (Tasks 1-4 and 6; the details are kept internally) and in the public `monei-node-sdk` (Task 5).
- **Cal.com API v2** (https://cal.com/docs/api-reference/v2/openapi.json, checked 2026-12-21):
  - **Headers:**
    - Bookings (`GET /v2/bookings/{uid}`, `POST .../confirm`, `POST .../decline` with `{reason}`) require `cal-api-version: 2026-02-25`.
    - Event types (`GET /v2/event-types`, `GET`/`PATCH /v2/event-types/{id}`) require `2026-06-12`.
    - Event-type webhooks take no version.
  - **Token:** the booking owner's token, with `BOOKING_WRITE` for confirm and decline.
  - **`BookingOutput_2024_08_13`:**
    - `uid`
    - `status` (`pending`|`accepted`|`rejected`|`cancelled`|`awaiting_host`)
    - `start`, `end`, `createdAt`, `updatedAt` (no `cancelledAt`)
    - `eventTypeId`, `hosts[]`, `attendees[]`, `title`
    - `cancelledByEmail`, `rescheduledFromUid`, `rescheduledToUid`
  - **`UpdateEventTypeInput_2026_06_12`:**
    - `confirmationPolicy`: `{type: "always", blockUnconfirmedBookingsInBooker, allowHostCalendarConfirmation}` or `{disabled: true}`
    - `successRedirectUrl`: `null` clears it; `""` gives 400. It needs a paid Cal.com team plan: else 403, and the 403 refuses the whole PATCH
    - `description`
    - It has no `forwardParamsSuccessRedirect`, which is output only and nullable.
  - **`EventTypeOutput_2026_06_12`:** `seats`, `recurrence`, `price`, `metadata`, `ownerId`, `forwardParamsSuccessRedirect`, `confirmationPolicy`, `successRedirectUrl` (nullable).
  - **Reschedule:** `RescheduleBookingInput.rescheduledBy`. A reschedule by the owner is confirmed at once. A reschedule by the attendee waits for confirmation.
  - **Webhooks:**
    - `POST /v2/event-types/{id}/webhooks` (`EVENT_TYPE_WRITE`) requires `active`, `subscriberUrl` and `triggers` (`BOOKING_REQUESTED`, `BOOKING_RESCHEDULED`, `BOOKING_CANCELLED`, `BOOKING_REJECTED`). `secret` is the HMAC key of `X-Cal-Signature-256`.
    - Delete one with `DELETE /v2/event-types/{id}/webhooks/{webhookId}`. **Never** `DELETE /v2/event-types/{id}/webhooks`: it deletes all of them.
  - **OAuth:**
    - `POST /v2/auth/oauth2/token` exchanges the code and refreshes the token.
    - Clients are made at app.cal.com/settings/developer/oauth. A client stays pending until Cal.com reviews it, and only its owner can use it meanwhile.
    - A new scope or redirect URI sends the client back to review.
- **Cal.diy source:**
  - The hosted product is the reference: where cal.diy differs, the spike answers win.
  - `bookingSuccessRedirect.ts`: the redirect fires for pending bookings and adds `uid` when `forwardParamsSuccessRedirect` is on. Not verified on a paid plan (Task 21).
- **MONEI `createPayment`:**
  - `expireAt`: Unix seconds, in the future, default 7 days. An overdue payment reads `EXPIRED`.
  - `autoRecover: false` gives one paid payment per `orderId` (Holded).
  - Holded's client has no refund and no send-link method; both are added.
- **MONEI `POST /v1/payments/{id}/link`** (checked 2026-12-22):
  - A scoped key with `payments:create` may call it.
  - **In test mode it mails only the account's `adminEmail`**; any other address gets 400.
  - The mail prints `description`, `orderId`, the amount and `customer.name`, and links to the MONEI payment page. With a phone and no `channel` it sends WhatsApp.
  - It refuses an order that is already paid, or that has another attempt in progress.

## Development Approach
- **testing approach**: Regular
- Complete each task fully before the next. Small, focused changes.
- Each task lists its tests as separate checkboxes, and each test names the bug it catches.
  - Tests cross the module's interface. They mock only the I/O edges: Cal.com and MONEI HTTP (nock, as Holded) and the clock.
  - Modules that write the table run in `service/test/integration` against DynamoDB Local (`useLocalTable`, as Holded), so conditional writes and races are real (D4, D7).
  - Expected values are literals from the spec, never constants imported from the code.
- **The state matrix (Technical Details) is the test list of Tasks 12 and 13.** Every row has one named test.
- All tests pass before the next task starts, except under the Preconditions rule.
- **Preconditions rule (from Holded):** a task whose `**Preconditions:**` line is not met (a release or deploy that only a person makes) gets ⚠️ and is skipped. exec continues with the next task. The skipped task is redone once the precondition is met.
- Update this plan when the scope changes.

## Testing Strategy
- **Integration tests on DynamoDB Local:** sign-in, MONEI key, event types, booking payments, routes, settings.
- **Unit tests:** the `calcom` client (nock), the webhook signature, `env.ts`.
- **E2E:** Playwright in `e2e/`, against the **dev** stack (`calcom.monei-dev.com`) with a real Cal.com test account and MONEI test mode (Task 18).

## Progress Tracking
- Mark items `[x]` as soon as they are done.
- Add newly found tasks with ➕, blockers with ⚠️.

## Pre-work: spike on a real Cal.com account (by hand, before exec)
No checkboxes. exec does not run it. Do it in a session with Aside, write each answer under its item, and apply the branch it names. **An open item blocks only the tasks that name it in their `**Preconditions:**` line.**

1. Create a Cal.com account and the OAuth client "MONEI" while it is pending:
   - confidential
   - the final scopes
   - two clients, because a pending client works only for the user who created it:
     - **"MONEI (dev)"** on a MONEI-owned account, redirect URI `https://calcom.monei-dev.com/api/oauth/calcom/callback`. Created 2026-12-22; it may stay pending
     - **"MONEI"** on another MONEI-owned account, redirect URI `https://calcom.monei.com/api/oauth/calcom/callback`. It is created once dev works
2. Make a personal event type with confirmation required, `blockUnconfirmedBookingsInBooker: true`, a `successRedirectUrl` to a request bin and an event-type webhook to the bin. Record each item below.
   - **Redirect:** does a pending booking's redirect carry `uid`? With `forwardParamsSuccessRedirect` null, is `uid` sent? If yes, treat null as on; if no, as off.
   - **Slot:** does a pending booking hide the slot from the next booker?
   - **Confirm guards:** what does a confirm of a cancelled and of a rejected booking return? What does a second confirm of an accepted one return?
   - **Signature:** what is the `X-Cal-Signature-256` format (hex? prefix?) and the envelope (`triggerEvent`, `payload.uid`)?
   - **Webhook retries:** does Cal.com retry after a 5xx or a timeout? If not, the `check` pass is the only safety net, and its intervals stay as written.
   - **OAuth:** what are the token lifetimes? Is the refresh token rotated on each refresh? Which error does a revoked grant give (`invalid_grant`)?
   - **Other payment app:** which output field shows one is on (`price > 0`, `metadata.apps`)?
   - **PATCH:** does a PATCH of `confirmationPolicy`, `successRedirectUrl` and `description` work with an OAuth token? Does `GET /v2/event-types` return only personal types?
   - **Restore "no redirect":** on a type that had no redirect, what does PATCH `successRedirectUrl: ""` do? Does an omitted field keep ours? Use the value that reads back null; if none does, `disable` sends `""` and the spike records what Cal.com shows.
   - **Price line:** PATCH a description with our marker line, then edit the description in the Cal.com UI, then GET it. Does the marker survive as written?
     - If it does, use the marker.
     - If not, use a plain line we can find by its exact text (`MONEI · <price> · …`) and match it by content.
   - **Reschedule by the booker:** is the new booking `pending`, with `rescheduledFromUid` set? Is the old one `cancelled` with `rescheduledToUid`? Which webhooks fire, on which uid, in what order?
   - **Reschedule by the host:** is the new booking `accepted` at once? Which webhooks fire and on which uid?
   - **Missed-booking scan:** does `GET /v2/bookings?status=unconfirmed&eventTypeIds=…` return the pending booking (and no accepted one)? If not, find the filter that does, and change `listUnconfirmedBookings`.
   - **Cancel time:** after a cancel, is `updatedAt` the cancel time? It is nullable in the spec. If it is the cancel time, use it when not null. Otherwise use `webhookAt`, or the time of our read.
   - **`cancelledByEmail`:** is it reliable enough to tell a host cancel from a booker cancel? If not, every cancel follows the booker rule, and a host refunds in full from the MONEI dashboard. The docs say so.
3. **Answers (2026-12-22, free plan, API key).** VERIFIED unless marked. The raw evidence is kept internally.
   - **Redirect:** needs a paid Cal.com team plan (403 on free). So the payment link goes by email, and the redirect is an extra (Task 21). Untested on a paid plan.
   - **Slot:** a pending booking holds the slot; a second booking gets 409. After a decline it is free again within about 1 s.
   - **Confirm guards:** confirm of an accepted, rejected or cancelled booking gives 400 with one and the same body. Decline of an accepted one gives 400, of a rejected one 200. **Decline of a cancelled one gives 200 and changes it to `rejected`.** So read the booking just before and after each call.
   - **Signature:** `X-Cal-Signature-256` is the lowercase hex HMAC-SHA256 of the raw body, no prefix. Envelope `{triggerEvent, createdAt, payload: {uid, status, …}}`.
   - **Webhook delivery:** 4 attempts in about 40 s after a 500, and in about 100 s after a timeout (about 20 s each). Then nothing. Events can come out of order and twice.
   - **PATCH (API key):** `confirmationPolicy` and `description` work. `allowHostCalendarConfirmation: false` is missing on read, so missing means `false`.
   - **Personal types:** `GET /v2/event-types` returned only personal types, on an account with no team. We also check `ownerId`.
   - **Restore:** `successRedirectUrl: null`, `confirmationPolicy: {disabled: true}`.
   - **Price line:** an HTML comment dies in a UI edit. A plain line survives exactly: use it and match it by content.
   - **Reschedule by the booker:** the new booking is `pending` with `rescheduledFromUid`, the old one `cancelled` with `rescheduledToUid`. One webhook: `BOOKING_REQUESTED` on the **new** uid.
   - **Reschedule by the host:** the new booking is `accepted` at once, also from a pending one. One webhook: `BOOKING_RESCHEDULED` on the **new** uid.
   - **"Request reschedule" by the host:** the old booking is `cancelled` with no `rescheduledToUid`; `BOOKING_CANCELLED` on the old uid. When the booker picks a time: `BOOKING_REQUESTED` on the new uid, and both links are set.
   - **Scan:** `status=unconfirmed&eventTypeIds=…&afterCreatedAt=…` with version `2026-05-01` returns only pending bookings, by start time, with `pagination.nextCursor`.
   - **Cancel time:** `updatedAt` is the cancel time at first. A location edit, a decline or a rebook moves it later. Keep the first one we see.
   - **`cancelledByEmail`:** it is not used: every cancel follows the booker rule.
   - **Other payment app (public source):** an entry in `metadata.apps` with a `price` above 0 that is not `enabled: false`; when no entry has a price, the type's own `price > 0`. An app that is switched off keeps its price in both places, so the type's `price` does not count when an entry has one. Other apps, such as analytics, have an entry too and take no money. Task 18 checks it on a real account.

   - **OAuth (pending client, signed in as its owner):**
     - The access token lives 30 min, the refresh token 30 days. A refresh returns a new refresh token, and the old one then gives 400 `invalid_grant`.
     - The five scopes cover the profile, event types (create, PATCH, delete) and event-type webhooks. No `WEBHOOK_*` scope is needed.
     - An invalid refresh token gives `invalid_grant` (DOCS).
     - `GET /v2/event-types` does not return team types, also when the user is a team admin.
   - **Redirect on a team trial:** still 403, with the UI showing the team plan. The cause is unknown.

   **Still open:** one reschedule check by hand, a gate of the production release (Task 18).

## Solution Overview
- **Payment by email link (approved 2026-12-22, replaces the redirect-only flow):**
  - The paid event type requires confirmation, with the slot held.
  - A booking request creates the MONEI payment, and MONEI emails the link to the booker. We confirm on `SUCCEEDED`.
  - A booking still unpaid at its deadline is declined by the sweep. The deadline is 2 hours after we first see the booking, or its `start` when that is earlier. The payment carries `expireAt` = that deadline. A late processor success after a decline is refunded.
  - One mail per chain. When a payment fails or expires, MONEI's page sends the booker from the same link to our `/return` page, which offers "Try again" until the deadline.
  - **Redirect (Task 21):** on Cal.com plans that allow it, the booker also lands on the payment page right after booking. Everything works without it.
- **Mail content and limits** (a booking form is public, so the address is not verified):
  - Our text in the mail is only the event type title, the start and the pay-by time. Never the booker's name, notes or the booking title. MONEI's template adds the booker's email address, the order id, the amount and the date.
  - Limits per connection and UTC day: 100 links, and 20 per address. Over a limit, a new booking is declined at once and no mail is sent. In test mode there is no address limit, because MONEI mails only the account admin.
- **The webhook is only a trigger.** Every decision comes from `GET /v2/bookings/{uid}` with the merchant's token. We never act on payload fields.
- **A reschedule keeps one payment (approved: support it).** Each booking row belongs to a chain (`chainId` = the uid of the first booking). A reschedule moves the chain to the new uid: no new charge, no refund. A payment covers only bookings of the same event type and host: when the new booking is of another one, the old one ends by its own refund rule, and the new one is treated like every new booking. The refund cutoff and the unpaid deadline belong to the chain, so a reschedule never extends them.
- **Snapshots (approved):** on creation, each booking row copies the price, the currency and the refund cutoff from `ET#`. Later edits, or turning MONEI off, never change what a booker paid under.
- **Refunds are per payment**, on the `PAY#` row: a full refund of what remains, idempotent and crash-safe. Any `SUCCEEDED` payment that is not the chain's current payment is refunded (double payments, late successes).
- **The connector sets up each event type:**
  - the confirmation policy, with `allowHostCalendarConfirmation: false`
  - a price line in the description, in a currency with two decimals: `amount` is in hundredths, and the line and the payment must show one price
  - the event-type webhook
  
  Turning MONEI off restores only those fields. The merchant's other description edits stay, also text on the same line as our price line.
- **Connection lifecycle (approved):**
  - A disconnect restores the event types and keeps the connection and its keys.
  - A new Cal.com sign-in by the same user reuses the connection.
  - Rows are purged only when no booking can still need a refund.
- **Key change (approved):** a MONEI key of another account or mode is refused while the connection has open bookings.
- **v1:** personal event types only. Team, seated and recurring types are greyed out, and so are types that take money through another app (`metadata.apps` with a price, or the type's own `price`; an app without a price is fine).
- **No host-cancel refund:** we do not read who cancelled, so a host cancel follows the refund rule like any other. The host refunds from the MONEI dashboard.
- **A booking without an online payment:** the merchant confirms it in Cal.com before the deadline (`confirmed_unpaid`), for example for cash. We never cancel it, and the booker can still pay until the deadline.
- **Known flaws, accepted:**
  - The booker gets Cal.com's "request submitted" email, then ours with the link.
  - A crash between the send and its record sends the same link twice.
  - In test mode the link reaches only the MONEI account admin, so a test booking must use that address.
  - A connection in `needs_reconnect` cannot call Cal.com, so its slots stay held until the merchant signs in again. While it has open rows or an event type that is on, the alarm fires once a day.
  - A payment keeps the description that it was made with. After a move of an unpaid booking, the payment page shows the first date and pay-by time; the payment counts for the new booking.
  - When Cal.com does not show an earlier booking of a reschedule, or after more than 10 reschedules that no webhook told us, the walk cannot find its chain, so the new booking asks for its own payment. `critical` tells support when a paid booking of the same event type can be the lost one.
  - A booking that is made in the few milliseconds between the time of a disconnect and its write can still ask for its payment. No money is lost.
  - The price is per event type. When a type offers several lengths, a move to another length of it keeps the payment and the price.
  - After a new sign-in, an event type that the disconnect did not reach is still on. The page shows it as on, and the merchant turns it off there.
  - A `confirmed_unpaid` booking that is rescheduled can wait for the merchant's answer in Cal.com. We do not answer for them, and the page says so.
  - A webhook for a booking that Cal.com refuses to show us is answered with an error, so it comes up to 4 times. Each delivery only reads again.
  - The sweep takes the connections in a new order each time. When a run ends early, which ones wait for the next run is chance.
  - The payment link in the settings page is built from a fixed address format (Task 18 checks it).
  - Only the first of several cancel webhooks has its hour as an unseen cancel. When a second one comes in that hour, every read until the end of the hour still shows no cancel, and Cal.com then dates the cancel after the refund cutoff, the payment is kept and the merchant refunds it by hand. A fix needs a second stored time, a change of the mark, and a rule for two windows that overlap: too much for a read that must be out of date more than once.
- **Copied from Holded, not shared.** No shared package until a third connector needs it.

## Technical Details

### Scopes (final, before the first review)
`PROFILE_READ`, `EVENT_TYPE_READ`, `EVENT_TYPE_WRITE`, `BOOKING_READ`, `BOOKING_WRITE`.

### Records (one table, keys as Holded)
- **`CALUSER#<calcomUserId>`** → `connectionId`: the uniqueness guard.
  - It is written in one transaction with the connection.
  - It is **kept on disconnect**.
  - The purge deletes it, on the condition that its `connectionId` still matches.
- **`CONN#<connectionId>`:**
  - `calcomUserId`, `calcomEmail`, `locale`
  - encrypted Cal.com tokens and `tokensVersion` (bumped on each refresh)
  - encrypted MONEI key, `mode` (`live`|`test`) and `moneiAccountId`, absent until a key is set
  - encrypted webhook secret, made at sign-in (Task 9)
  - `status`: `active` | `needs_reconnect`
  - `disconnectedAt` (absent = connected), `purgingAt`, `lastScanAt`
  - `keySeq`: a counter that every `BK#` and `PAY#` create, every unlocked mark and each write of an event type whose setup or restore is open increments, so that a key change or a purge cannot cross new work
  - `alerts`: one timestamp per alert kind. The map is there from the sign-in, so that each write changes only its own entry
- **`ET#<eventTypeId>`:**
  - `title`, `amount` (minor units), `currency`, `paymentMethods[]`, `refundHoursBefore` (absent = off)
  - `enabledAt`: a booking created before it is not ours. Set by `enable` when there is no `ET#`, or from `restoring` or `stopped`; kept otherwise. From `restoring`, `enable` first runs the list step of the restore: the new time hides the older bookings from every scan
  - `connectionId`, `eventTypeId`
  - `attempts`, `failingSince`, `alerts`: see Alarms › Stuck rows
  - `missing`: the time of the first 404 for each thing that the row reads, by its id (Missing and gone)
  - `version`: goes up with each write; a worker that outlived its lock writes nothing
  - `original: {confirmationPolicy}`
  - `releasedAt`: when the merchant turned payments off (the time of the disconnect, when that did it), or we stopped them. The connection is read again for it, as a disconnect can come during the run: the earlier time counts. Stored before the first Cal.com call of the restore, and never moved. A booking made later is not ours, also while Cal.com still has our policy: the merchant answers it. An earlier booking without a row, and one that has a row, keep their rules
  - `status`: `enabling` | `ok` | `broken` (our settings could not be re-applied) | `restoring` | `stopped` (restored because the type is no longer eligible; kept only to show why), the last three with `reason`
- **`BK#<uid>`:**
  - `chainId`, `eventTypeId`, `start` (absent after a move, until the first read of the new booking)
  - snapshots: `title`, `amount`, `currency`, `paymentMethods`, `refundHoursBefore`, `refundCutoffAt` (`start` − `refundHoursBefore`; both are absent when the rule is off; on each move it becomes the lower of the old cutoff and the new `start` − `refundHoursBefore`)
  - `deadlineAt`: the lower of the row's creation + `DEADLINE_MINUTES` and `start`. A move keeps the lower of the old one and the new `start`
  - `linkSentAt` (absent = the chain's link is not sent yet), carried by a move; `linkError`: the last reason a create or a send was refused
  - `paymentId` (the current one), `state`, `stateAt` (when it got that state), `movedTo` (the uid that came after this one: where the chain went, or, on `cancelled_kept`, a booking with a chain of its own)
  - `cancelledAt`: the first cancel time that Cal.com showed us, never moved later and never taken from a 404
  - `isConfirmOwed`: on a `confirmed` row that a move made, until a read shows the new booking as `accepted`
  - `webhookAt`: set only by a `BOOKING_CANCELLED`/`BOOKING_REJECTED` webhook. A read that finds no cancel moves it to `unseenCancelAt`, or clears it when it is 1 hour old
  - `unseenCancelAt`: an unseen cancel. A read that finds no cancel clears it once it is 1 hour old; a move does not take it along
  - `paymentCount`: the payments made for the chain, carried by a move
  - `markSeq`; `attempts`, `failingSince`, `alerts`, `missing` as on `ET#`
- **`PAY#<paymentId>`:**
  - `uid`, `chainId`, `moneiAccountId`, `mode`
  - `refund`: absent | `refunding` | `refunded` | `refund_failed`; `refusals`: how many times in a row MONEI refused it
  - `markSeq`; `attempts`, `failingSince`, `alerts`, `missing` as on `ET#`. A refund or a last read that starts clears `missing`
- **`MAIL#<UTC day>`** and **`MAIL#<UTC day>#<hash of the address>`** (lower case, `+tag` removed): the link counters, in the connection's partition, with a TTL of 2 days.
- **Two sparse indexes:**
  - **`due`** (Holded's `duePK`/`dueSK`) holds urgent work, due now or at a deadline:
    - `BK#` rows that are `pending` (now while `linkSentAt` is absent, else at `deadlineAt`) or `paid`
    - `BK#` rows marked by a webhook
    - `PAY#` rows marked by a callback or in `refunding`
    - `ET#` rows in `enabling` or `restoring`
  - **`check`** (`checkPK`/`checkSK`) holds the slow re-reads:
    - `BK#` rows that are `confirmed` or `confirmed_unpaid`: hourly within 48 h of `start`, else daily, plus one read after `start`
    - `ET#` rows, for drift: hourly
    - every `PAY#` that ends unpaid or stops being the chain's current payment (row 21, a cancel, a replacement by row 23 or "Try again"), and the unpaid payment of a `confirmed_unpaid` booking that leaves `check` after its start (row 18): one last read 1 hour later, set in the same transaction. A paid result there follows the same rows as from `due` (3, 15, 19, 20) before the key is cleared. `PENDING_PROCESSING` there is not an end: the row goes to `due` with the back-off until the payment is paid or ended. Until then the row is open, so the key cannot change under a late processor success. After a disconnect, a last read whose key MONEI refuses 5 times in a row is given up with only a warning, unless the booking still waits for its money
  - A row stays in an index while it has work and leaves it when it has none. Terminal states remove both indexes.
  - **Back-off:** a row that could not advance (a held cancel, a link not sent, a confirm that did not reach `accepted`, a refund 401/409/429/5xx, any `BK#` while `needs_reconnect`) goes back in `due` at now + 5 min × 2^`attempts`, at most 1 h (as Holded `booking/book.ts:177`). The sweep reads `due` oldest first, so stuck rows never block the rows behind them.
  - **After a read with no change:** a `pending` row goes back in `due` at `deadlineAt` while that is in the future (or at its back-off time, when sooner), and at its back-off time after that; a `paid` row at its back-off time; `confirmed` and `confirmed_unpaid` rows go back on their `check` time.
- **Every mark bumps `keySeq`:** the unlocked callback and webhook marks are transactions that also increment `CONN#.keySeq`, on the condition that `purgingAt` is absent. So a key change or a purge that read `hasOpenRows` before a mark fails its `keySeq` condition. A mark refused by `purgingAt` answers 500 and logs `critical`.
- **`hasOpenRows`** (`connections.readOpenRows(connectionId)`, which returns `{connection, hasOpenRows}`) is a strongly consistent Query on the connection's base-table partition, never the GSIs (they lag). It is true while any `BK#` or `PAY#` item carries a `due` or `check` key, or any `ET#` is `enabling` or `restoring`. A `confirmed` row that left `check` after `start` (row 18) is not open. It reads `keySeq` (a strongly consistent GetItem) **before** the Query and returns that value, because a multi-page Query is not a snapshot. Both the key change and the purge use it.
- **`markSeq`** on `BK#` and `PAY#`: every unlocked mark increments it. A lock holder reads it before its external reads, and its write is conditional on it being unchanged. If the condition fails, the row stays in `due` and the next run reads it again.
- **Missed-booking scan:** when `CONN#.lastScanAt` is older than 15 minutes and the connection has enabled types, `GET /v2/bookings?status=unconfirmed&eventTypeIds=…&afterCreatedAt=<lastScanAt − 1 h>` (`listUnconfirmedBookings`, `limit=100`; only bookings that wait for confirmation, so one or two pages in practice). It follows `pagination.nextCursor` to the last page and works on each page before it reads the next one, so a page that fails or a deadline that ends does not keep the earlier bookings from their row. Each pending booking with no `BK#` is handled as a uid with no row (Locks, so the `rescheduledFromUid` walk applies). `lastScanAt` advances to the scan's start time only after the last page is done and when each listed booking of our chains has a row: two bookings can come from one earlier one, and its chain moves to only one of them. The next scan then gives the other a chain of its own. A booking made after the start of the scan is left to the next one, or to the restore when the merchant disconnected meanwhile. A booking that is not ours never holds the scan up. This is the only safety net for a lost `BOOKING_REQUESTED`: without it the booker gets no link. The deadline runs from our first sight, so a late find still gives the full time to pay.

### Locks
- **`runWithLock(connectionId, "chain#" + chainId, run)`** wraps every booking or payment change that calls Cal.com or MONEI. There is one lock per chain, so the old and the new uid of a reschedule never run at the same time.
- **`runWithLock(connectionId, "et#" + eventTypeId, run)`** wraps enable (also a change of the settings), disable and the sweep's work on the type. On `"held"`: the settings routes answer 409 ("busy, try again"); the sweep skips the type until its next run.
- **`runWithLock(connectionId, "tokens", run)`** wraps a token refresh. A refresh writes its result (the new pair, or `needs_reconnect`) only on the condition that `tokensVersion` is still the one it sent. A sign-in replaces the pair and bumps `tokensVersion`, so an old refresh can never overwrite it. Cal.com ends the old refresh token when it answers, so an answer that we cut off costs the merchant a new sign-in: the call has a cap of 20 s, not the usual 8 s, and starts only with 9 s left before the deadline. With less it is `retryable`.
- **Every transition is one DynamoDB transaction:**
  - the `BK#` state, the `PAY#` change and the index keys together
  - all of it conditional on the expected source states, `markSeq`, and the `paymentId` read at the start (absent, or the one being replaced). So a worker that stalls past its lease cannot overwrite the payment of its successor
- **Every locked run has one 25 s deadline for all its outbound calls** (Holded's `Deadline`, one per sweep row; 15 s in the webhook handler), below the 30 s lease in `db/locks.ts`. No Cal.com or MONEI call starts after it, so a second worker never runs beside the first.
- **A DynamoDB `TransactionConflict` is not a failed condition.** Every create and mark of a connection writes `CONN#.keySeq`, so two bookings at once collide. Retry it up to 5 times with jitter. Only `ConditionalCheckFailed` means a changed state, key or purge.
- **On `"held"`** (the lock never waits, as Holded):
  - **A uid with no row** (a webhook, the scan):
    1. Read the booking. With `rescheduledFromUid`, walk it back until a `BK#` of this connection is found (at most 10 steps). When one of them has a row but is gone, when Cal.com refuses to show one, or after 10 steps, the walk ends there. A 404 of one without a row ends it only when the booking that we handle is 1 hour old; before that it is a failed read, and the webhook or the scan comes again. After a walk that ended like this, the new chain logs `booker_may_pay_twice` when the connection has a paid booking of the same event type that did not move.
    2. Row found, not `closed_unpaid` or `cancelled_refunded`, and with no `movedTo`: mark it `due` now, unlocked. `cancelled_kept` is marked too: this is how a "Request reschedule" keeps its payment. When its payment does not cover the booking that came right after it (Reschedule notes), go on with step 3 at once: the found row ends in its own run. Else try its chain lock and do the move; when held, the sweep does it. When the new uid still has no row after that move, it is handled once more (step 3).
    3. No row found, a row whose payment does not cover the next booking, an ended chain (`closed_unpaid`, `cancelled_refunded`), or a `moved` row whose `movedTo` is another uid (a second rebook from one old booking): row 1 or 2, as one conditional create, `due` now. Then try the lock and send the link; when held, or past the time budget, the sweep sends it.
  - **MONEI callback:** first an unlocked write puts the `PAY#` in `due` now, on the condition that `refund` is absent. Then it tries the lock. When the lock is held, it answers 200, and the sweep finishes the work within 5 minutes.
  - **Cal.com webhook:**
    - First an unlocked write puts the `BK#` in `due` now, on the condition that the state is not terminal. A uid with no row is handled as above. For a `BOOKING_CANCELLED`/`BOOKING_REJECTED` trigger (the trigger is in the signed body) it also sets `webhookAt` when absent. Then it tries the lock. When a cancel found no row to mark, it marks once more after the claim, with the time of its arrival: the row can be there since a moment ago.
  - **Pay visit (`/return`, `/retry`, Task 21):** retries the lock 3 times, 500 ms apart, then shows a "processing, reload" page.
  - **Token refresh:** when the lock is held, wait 1 s and read the stored tokens again.
    - If `tokensVersion` changed, use the new pair.
    - If not, the call is `retryable`.
    - A held lock never gives `reconnect`.

### Booking state matrix
**Read order** for a row:
1. Read the current payment, when one exists. **Paid** means `SUCCEEDED`, `PAID_OUT` or `PARTIALLY_REFUNDED` (Holded `pay/decide.ts:18`); everywhere below, `SUCCEEDED` means paid. A paid payment goes first: apply row 3 or 15. `PENDING_PROCESSING` means in progress: never cancel or decline; back off. `REFUNDED` before we confirmed counts as not paid. Then read the booking.
2. In the booking, check in this order:
   1. `rescheduledToUid` set
   2. `cancelled` or `rejected`
   3. `status`; `awaiting_host` counts as `pending`

**Cancel a `PENDING` payment** as Holded `cancelAndDecide` (`handlers/pay.ts:213-229`): when MONEI refuses the cancel, read the payment again.
- Paid → apply row 3 first.
- `PENDING` or `PENDING_PROCESSING` → no close and no decline; the row backs off and retries.

**Cancel time** of a `confirmed` booking: the lower of `updatedAt` (when not null) and `webhookAt` (when set), at the first read that shows the cancel; with neither, the time of that read. An unseen cancel (`unseenCancelAt`) counts like `webhookAt` here, and nowhere else: it ends no booking, starts no refund for a booking that is gone (row 17a), and keeps no row open (row 18a). While there is one, the row is read again 1 hour after the webhook, also after the `start`. So a cancel webhook that was not true can only date a real cancel too early when the real one comes before that read. It is stored as `cancelledAt` and used from then on. A 404 gives no cancel time. For a booking that is gone, only a time that we have already counts (row 17a).

**Missing and gone** (`missing.ts`, the one rule for a 404 of a booking, a payment or an event type that we know):
- A 404 is a failed read like any other: nothing is decided, and the row is read again after the normal back-off. The row keeps the time of the first 404 (`missing`). A read that finds the thing clears it.
- After 1 hour with no read that finds it, the thing is gone. Then rows 17a, 17b and 22a apply, a payment to refund ends `refund_failed`, and an event type counts as deleted.
- This hour comes before the end of a booking that we cannot read (row 18a): while a booking, or the one that came after it, is missing for less than 1 hour, the row does not end, and after that hour a 404 ends it by rows 17a and 17b, and any other failure by row 18a.
- A uid with no row has no place for the time: its webhook answers 502, so that Cal.com sends it again.
- A payment row of another MONEI account is not read: our key does not open it.

**Who cancelled does not matter.** `cancelledByEmail` is never read.

| # | Row state | Event | Action | New state |
|---|---|---|---|---|
| 1 | none | booking `pending`, created after `enabledAt`, a usable `ET#` of this connection (`enabling`, `ok` or `broken`: Cal.com holds the slot in all three), owner = connection | create with snapshots, then row 23 | `pending` (due now) |
| 2 | none | any other booking: not `pending`, older than `enabledAt`, newer than `releasedAt` or the disconnect, or no usable `ET#` (off, `restoring`, `stopped`, other connection) | nothing | none |
| 3 | `pending` | current payment `SUCCEEDED` | — | `paid` (due now) |
| 4 | `pending` | booking `rescheduledToUid`, payment not `SUCCEEDED` | create the new uid's row `pending` with the same payment and `linkSentAt`; move `PAY#.uid`. The emailed link stays valid | `moved` |
| 5 | `pending` | booking `cancelled`/`rejected`, payment not `SUCCEEDED` | cancel the `PENDING` payment (its `PAY#` then follows row 21, as in rows 6 and 17) | `closed_unpaid` |
| 6 | `pending` | past `deadlineAt`, payment not `SUCCEEDED`, booking `pending` | cancel the `PENDING` payment, read the replaced payments whose `PAY#` still has work, read the booking again, decline only if still `pending`. A replaced payment that is `SUCCEEDED` becomes the current one and the row `paid`; one that is in progress, or whose read failed: try again later. One that is gone does not count. The reason says that the payment did not come in time, or, when no link went out, that we could not send it | `closed_unpaid` |
| 7 | `pending` | past `deadlineAt`, booking `accepted` (host confirmed by hand) | — | `confirmed_unpaid` (check) |
| 8 | `paid` or `confirmed` | booking `pending` | confirm, then read again in the normal read order: `rescheduledToUid` → row 10 under the same lock; `accepted` → stays `confirmed`; `cancelled`/`rejected` → from `paid` row 11, from `confirmed` (a moved booking) rows 12-14, with `critical` | `confirmed` (check) |
| 9 | `paid` | booking `accepted` | no confirm call | `confirmed` (check) |
| 10 | `paid`/`confirmed`/`cancelled_kept` | booking `rescheduledToUid`; from `confirmed` only when the merchant did not refund the payment in MONEI (else the old row ends `cancelled_refunded` with `movedTo`, and the new uid follows row 1); from `cancelled_kept` only when the payment is still paid and `PAY#.moneiAccountId` and `mode` are the connection's (else the old row stays and the new uid follows row 1) | create the new uid's row in the same state (`confirmed` from `cancelled_kept`, with `isConfirmOwed`), with `paymentId` and the snapshots, due now; move `PAY#.uid` | `moved` |
| 10a | `pending`/`paid`/`confirmed`/`confirmed_unpaid`/`cancelled_kept` | booking `rescheduledToUid`, and the new booking is of another event type or host | the old booking ends as a cancelled one: rows 5, 11, 13, 14 or 17, with the same cancel time. The new uid follows row 1 or 2 when it is claimed | as in that row; `cancelled_kept` gets `movedTo`, in the same write |
| 11 | `paid` | booking `cancelled`/`rejected` | `PAY#` → `refunding` | `cancelled_refunded` |
| 12 | `confirmed` | booking `rejected` (only the host can do that) | `PAY#` → `refunding` | `cancelled_refunded` |
| 13 | `confirmed` | booking `cancelled`, `cancelledAt` <= `refundCutoffAt` | `PAY#` → `refunding` | `cancelled_refunded` |
| 14 | `confirmed` | booking `cancelled`, no rule or too late | — | `cancelled_kept` |
| 15 | `confirmed_unpaid` | current payment `SUCCEEDED` | — | `paid` (due now), then row 9 or 11: money that comes after a cancel goes back |
| 16 | `confirmed_unpaid` | booking `rescheduledToUid`, payment not `SUCCEEDED` | create the new uid's row `confirmed_unpaid` (never declined) with the same `paymentId`; move `PAY#.uid` | `moved` |
| 17 | `confirmed_unpaid` | booking `cancelled`/`rejected`, payment not `SUCCEEDED` | cancel the `PENDING` payment | `closed_unpaid` |
| 17a | `confirmed` | the booking is gone, or the one in its `rescheduledToUid` (then also `cancelled_kept`) | log `paid_booking_gone` once. With a recorded cancel (`cancelledAt`, else `webhookAt`) <= `refundCutoffAt`: `PAY#` → `refunding`. Else keep the row in `check` until its `start`: the booking can come back. The hour of a 404 of either booking comes before row 18a | `cancelled_refunded`, else same |
| 17b | `pending`/`paid`/`confirmed_unpaid` | the booking is gone, or the one in its `rescheduledToUid` | as if it was cancelled (row 5, 11 or 17). For a paid one also log `paid_booking_gone`. The payment link stays valid until then: money that comes in goes back | `closed_unpaid` or `cancelled_refunded` |
| 18 | `confirmed`/`confirmed_unpaid` | first read after `start`, booking unchanged | leave `check`. With an unseen cancel, one more read first | same |
| 18a | any but `paid`, or `confirmed` with a recorded cancel or `isConfirmOwed` | 7 days after `start`, and Cal.com still does not let us read the booking, or the one in its `rescheduledToUid` (`needs_reconnect`, or a refusal or an outage for 1 hour), and neither of the two is missing for less than 1 hour | `confirmed`/`cancelled_kept`, when only the one in its `rescheduledToUid` cannot be read: log `booking_not_checked`, once, also when a scan gives the row work again. `pending`: cancel the `PENDING` payment, as row 5. The unpaid payment gets its last read. The others stay in `due`: only a person can tell whether the booking took place, or whether the cancel is owed a refund | `pending` → `closed_unpaid`, else same; no work left |
| 19 | any | a `PAY#` in `due` whose payment is `SUCCEEDED` and is not the live row's current payment (the chain ended, or a replaced payment) | `PAY#` → `refunding`. Exception: on a `pending` or `confirmed_unpaid` row, cancel the current payment; when it was not paid, the late one becomes the current payment and the row `paid` | same, or `paid` |
| 20 | `confirmed`/`cancelled_kept`/`cancelled_refunded` | the current payment `SUCCEEDED` again | `PAY#` leaves `due`, no refund | same |
| 21 | any | a `PAY#` in `due` whose payment is `FAILED`, `CANCELED` or `EXPIRED` | `PAY#` leaves `due` and gets its last read in `check`, 1 hour later; when still unpaid then, it leaves `check` | same |
| 22 | any | a `PAY#` in `due` whose payment is still `PENDING` | the `BK#` handles it; `PAY#` leaves `due` | same |
| 22a | any | a `PAY#` whose payment is gone, or is of another MONEI account | `PAY#` has no work left. Log `payment_gone` or `payment_not_ours`: `critical` when the money was not decided about (the row waits for it, the chain ended unpaid, or it is a replaced payment), else a `warning` | same |
| 23 | `pending` | `linkSentAt` absent, booking `pending` or `accepted`, before `deadlineAt` | create the payment when there is none, or when the current one is `FAILED`, `CANCELED`, `EXPIRED` or gone (no mail-limit check, no second count); then send the link (MONEI payment › Link) | same, due at `deadlineAt` |
| 24 | `pending` | no payment yet, and row 23 finds a mail limit reached | decline with the reason, then read back; no payment, no mail | `rejected`/`cancelled` → `closed_unpaid`; `accepted` → `confirmed_unpaid` |

**Reschedule notes:**
- **A payment covers only bookings of the same event type and host** (`coversBooking`, the one rule for "does this chain go on to that booking?"). The lock holder checks it on the new booking, which it reads before each move (rows 4, 10 and 16). A claim checks it on the booking that came right after the row that the walk found. When the new booking is of another event type or host:
  - The old booking ends by row 10a. When the new one is ours, it gets its own payment, by the terms of its own event type. When it is not ours, we do nothing for it.
  - A `cancelled_kept` row gets `movedTo`, so a later booking after the same one starts a chain of its own too.
- **No event type id:** Cal.com gives none for a booking of a deleted event type. While it still shows the event type of the old booking, the new one is of another. When it shows neither, the chain moves on: the booker paid, and nothing says that the event type changed. Both cases log the warning `reschedule_type_unknown`.
- **The new booking cannot be read:** the chain does not move. The old row waits like after each failed read, and ends by row 17a or 17b when the new booking is gone, or by row 18a.
- **New uid seen first:** the walk above finds the old row, and the move (rows 4, 10, 16) runs under its chain lock. Then the new row continues.
- **Host reschedule:** the new booking is `accepted` at once. Cal.com sends only `BOOKING_RESCHEDULED`, on the new uid, so the walk finds the old row. If that webhook is lost, the `check` read of the old row finds `rescheduledToUid`. The new row then follows row 8 or 9. A `pending`, unpaid chain moves by row 4 and then follows row 3 or 7.
- **"Request reschedule" by the host:** the old booking reads as a plain cancel, so rows 13 and 14 apply first.
  - Refunded: the new booking starts a new chain and is paid again.
  - Kept: the new booking takes over the paid chain (row 10), with no second payment.
  - Kept, but the MONEI account changed since, or the payment is gone: a new chain, with a `critical` log, because the booker pays twice and the merchant must refund by hand.
- **"Request reschedule" and the booker rebooks before our first read:** the old booking already has `rescheduledToUid`, so row 10 moves the payment and nothing is refunded. This is on purpose: the booker has a paid booking and keeps the first refund cutoff.
- **Cancel after a move:** a row moved from `confirmed` stays `confirmed`, so its cancel follows rows 12-14. Its `refundCutoffAt` is the lower of the old one and the new `start` − `refundHoursBefore`, so a move earlier or later never widens the refund window.

**Refunds** (on `PAY#`, in `due`). First read the payment:
- `REFUNDED` → `refunded`.
- Otherwise refund `amount − refundedAmount` → `refunded`.

When the refund call fails:
- 401/403 stays `refunding`.
- 408, 409, 429, 5xx and no answer stay `refunding`.
- Any other 4xx → read the payment again: the merchant can refund at the same moment. Paid back → `refunded`. Else it stays `refunding` for the back-off, and the third refusal in a row gives `refund_failed`, with `critical`. `refusals` counts only these answers, and one that does not show the payment as paid; any other failure sets it back to zero.
- A payment that is gone → `refund_failed`, with `critical`.

### MONEI payment
- `orderId` = booking uid, `autoRecover: false`, `expireAt` = `deadlineAt`
- `amount`, `currency`, `allowedPaymentMethods` from the row's snapshots
- `customer` = the booker's email only: no name, no phone. The booker is the attendee whose address is `bookingFieldsResponses.email`, else the first attendee: the guests of a booker are attendees too
- `description` = the `BK#` title snapshot, the start in the attendee's time zone, and the pay-by time. MONEI accepts no link in a description. Check the whole text for one (a host name with a path, such as `Dr.Smith/Dr.Lee`, also counts); when it has one, replace the title by "Cal.com"
- `callbackUrl` = `/api/callbacks/monei/{connectionId}`, `completeUrl`, `failUrl` and `cancelUrl` = `/api/pay/{connectionId}/return?uid=`
- **Create order:**
  1. The `BK#` row exists (row 1; its create increments `CONN#.keySeq`).
  2. `createPayment` with the stored key.
  3. One transaction writes `BK#.paymentId` and the `PAY#` row and increments `CONN#.keySeq`, on the condition that `moneiAccountId` and `mode` are the ones used in step 2, and that `BK#.paymentId` is still the one read before step 2. When the condition fails (a key changed, or another worker was faster), cancel the new payment and back off (`/retry` shows an error page).
  
  When step 2 times out or the process stops before step 3, no link was sent, so nobody can pay that payment. It expires at `expireAt`. The next run makes a new payment.
- **Link** (row 23, under the chain lock, always after step 3):
  1. Read the two `MAIL#` counters before `createPayment`. Only when the chain has no payment yet; sending an existing payment's link again skips the check. At a limit: row 24, with `critical` once a day for the connection limit.
  2. The step 3 transaction also adds 1 to both counters. Two bookings at the same moment can pass the limit by one; accepted.
  3. Send only a payment that reads `PENDING`: the booker can pay no other one. `createPayment` can itself answer `FAILED` (for example, no provider for the method): store `linkError`, do not record the payment, back off.
  4. `POST /v1/payments/{id}/link` with `customerEmail`, `channel: EMAIL` and the attendee's language (es, ca, en, fr, pt, else en).
  5. Write `linkSentAt`.

  - A timeout, 429 or 5xx in step 4: back off and send the same payment's link again.
  - A 4xx of the create or the send: back off, and store `linkError` for the settings page. In test mode the usual reason is an address that is not the account admin's.
  - **Time budget:** the webhook handler has 15 s for all of it (Cal.com gives up after about 20 s). Past that it answers 200 and the sweep goes on.
- **"Try again"** (`POST /api/pay/:connectionId/retry`) shows a current `PENDING` payment again. Only when that one has ended does it create a new one, with the same `orderId`. It reads the booking first, and then checks the deadline and the other conditions again with the row as it is after that read. It sends no mail and sets `linkSentAt`. If an old attempt still ends `SUCCEEDED`, row 19 applies. A chain gets at most 10 payments, also over its moves; after that the closed page shows. The stage throttles the `/api/pay/*` routes.
- **"Try again" and a pay visit (Task 21) create a payment only** when the row is `pending`, before `deadlineAt`, on an active, connected connection, and the current payment is absent, gone, `FAILED`, `CANCELED` or `EXPIRED`, and the chain has fewer than 10 payments.
- **What `/return` and a refused "Try again" show:**
  - `paid`, `confirmed`, `confirmed_unpaid` → the booking URL
  - `closed_unpaid`, `cancelled_kept`, `cancelled_refunded`, or `pending` past `deadlineAt` or after its 10th payment ended → the closed page
  - `pending` before `deadlineAt`, by the current payment:
    - `PENDING` → a page with a "Pay" button to its MONEI page (the booker pressed "back", or opened the mail of an older payment)
    - `PENDING_PROCESSING`, or a payment in its 3DS or Bizum step (Holded `isInChallenge`) → the processing page
    - `FAILED`, `CANCELED`, `EXPIRED` → "Try again". A payment can read `EXPIRED` 6 to 15 minutes after the booker starts 3DS or Bizum, so `EXPIRED` does not mean our deadline is over, and only a read shows it
  - `needs_reconnect` or disconnected → the "payments are paused" page
  - Cal.com or MONEI fails during the visit → a "try again later" page; a uid with no row → "not found"
- **Payment methods in v1:** card, Bizum, Apple Pay, Google Pay. MB WAY and Multibanco are left out: a booker can complete them long after our deadline.

### Callback checks (Holded's)
1. An unknown connection gets 204.
2. No `PAY#` row gets 401, with no MONEI call.
3. Read the payment with the connection's key. Act only when all of these match:
   - `accountId` = `CONN#.moneiAccountId`
   - `livemode` matches the connection's mode
   - `orderId` is in the `PAY#` row's chain
   - `amount` and `currency` = the row's snapshots

### Routes (all under `/api`)
- `GET /api/oauth/calcom/start`, `GET /api/oauth/calcom/callback`
- `POST /api/connect/start`, `GET /api/connect/callback` (Task 16)
- `GET /api/pay/:connectionId` (Task 21), `GET /api/pay/:connectionId/return`, `POST /api/pay/:connectionId/retry` (Holded's pay-form origin check)
- `POST /api/webhooks/calcom/:connectionId`
- `POST /api/callbacks/monei/:connectionId`
- `GET /api/connection`, `PUT /api/connection/key`, `DELETE /api/connection`
- `DELETE /api/session`
- `GET /api/event-types`, `PUT`/`DELETE /api/event-types/:id`, `GET /api/bookings`

### Sweep
- **Schedule:** `rate(5 minutes)`, `timeout: 240`.
- **Order per connection:**
  1. `due` rows, at most 20: `ET#` → Task 11, `BK#` and `PAY#` → Task 12
  2. `check` rows, at most 20
  3. the missed-booking scan, when due
  4. the `check` rows that are left
  5. the report of a connection that cannot work (Alarms), then the purge
- One connection's failure never stops the others. 10 connections run in parallel.
- **Time budget:** 200 s for the run and at most 60 s per connection, checked before each row and each step. What is left waits for the next run. Each run takes the connections in a new, random order. A Lambda timeout writes no `critical` log.
- **`needs_reconnect`:** no Cal.com call and no `BK#` change until 7 days after its start or its move (row 18a). `PAY#` refunds still run (MONEI only).
- **Disconnected:** declines, refunds, restores and `check` reads go on with the kept tokens and key. An `ET#` that is still `enabling`, `ok` or `broken` (a held lock kept it from the restore of the disconnect) is restored, and an `enabling` write is refused.
- **Purge** (Task 12):
  - It runs when `disconnectedAt` is older than `RETENTION_MS`, `hasOpenRows` is false, and no `ET#` is `ok` or `broken` (its type would hold each booking with nobody to answer).
  - It first sets `CONN#.purgingAt`, on the condition that `disconnectedAt` and `keySeq` are unchanged since its `hasOpenRows` read. A sign-in on a connection with `purgingAt` shows "try again in a minute" and changes nothing.
  - Then it deletes the `CONN#` partition, and `CALUSER#` on the condition that its `connectionId` matches.
  - Past `MAX_RETENTION_MS` with open rows, it logs `critical` once and does not purge.

### Alarms
Two `critical` metric filters (one per log group) and one alarm. A deploy without `ALARM_TOPIC_ARN` fails.

**Log first, then save:** each alarm is logged before the write that saves the state, ends the work or stores that the alarm was raised. When the write fails or the process stops before it, the next run logs it again. So "once" below means once in normal use, and two workers at the same moment can both log it.

**Stuck rows (the general rule):** each `BK#`, `PAY#` and `ET#` row counts the tries that did not advance it (`attempts`) and keeps the time of the first one (`failingSince`). When a row did not advance for 1 hour, whatever the reason, it logs `critical` once; a row that advances starts again from zero. A booking row whose last read got a 404 logs nothing here: that ends within the hour, and has its own alarm. The kind says what is at stake:
- `booking_not_ended`: a `pending` row, counted from its deadline at the earliest
- `booking_not_confirmed`: a `paid` row, or a `confirmed` one with `isConfirmOwed`
- `booking_not_checked`: any other booking row, such as a `confirmed` one that we cannot read. Row 18a also logs it, when only the booking that came after it cannot be read
- `link_not_sent`: a live `pending` row with no link sent, after 15 minutes
- `refund_not_done`: a refund that is owed, also on a disconnected connection
- `payment_not_settled`: another payment row
- `event_type_stuck`: a setup or a restore that does not end, or a type that stays `broken`: its bookings can go through without a payment

**Connections that cannot work** (`connection/stalled.ts`), once a day:
- `needs_reconnect`: Cal.com needs a new sign-in, and there are open rows or event types that are on. The rows themselves then log nothing. After a disconnect it is logged once
- `scan_overdue`: event types are on, and no missed-booking scan was complete for 3 hours

**Single events:**
- `refund_failed`: MONEI refused a refund three times in a row, or the payment to refund is gone
- `paid_booking_gone`: a `confirmed` or a `paid` booking is gone (rows 17a and 17b). Once, and again only when the booking came back in between
- `payment_gone`: a payment is gone before its money was decided about; else a `warning`
- `booker_pays_twice`, `kept_payment_not_moved`: the money of an earlier booking stays with the merchant, and the new booking cannot use it
- `booker_may_pay_twice`: a new chain after a walk that found a gap or reached its limit
- `confirmed_booking_cancelled`: a confirm that reads back `cancelled` (row 8)
- `payment_not_ours`, when the payment row belongs to another MONEI account or mode and its money was not decided about; else a `warning`
- once per connection and day: the mail limit of the connection, and a MONEI 401/403 on a connected connection
- once per connection: open rows past `MAX_RETENTION_MS`
- every time: an error of ours in the sweep or on a route that moves money. A failed Cal.com or MONEI call is a `warning`: it is tried again, and the rules above report work that stays undone

**No alarm in normal use:** a short outage of Cal.com or MONEI, a row in back-off for less than an hour, a merchant who disconnected with nothing open, a booking deleted in Cal.com after the last read (the first one after its start).

## What Goes Where
- **Implementation Steps:** code in MONEI-Calcom, the registration of the Connect client, and the docs page.
- **Post-Completion:** the Cal.com OAuth review, AWS setup, releases and deploys, the listing mail.

## Implementation Steps

### Tasks 1-4: Register the `calcom` Connect client in the MONEI services
**Repos:** private. The steps and their order are kept internally.

- [x] Connect with MONEI knows the client `calcom` ("Cal.com") with the callback path `/api/connect/callback` on `calcom.monei.com` and `calcom.monei-dev.com` (done 2026-12-22)

### Task 5: Add the `calcom` client to monei-node-sdk Connect
**Repo:** MONEI/monei-node-sdk (public)

**Files:**
- Modify: `connect.ts`, `tests/connect.test.ts`, `README.md`

- [x] add `calcom` to `CLIENTS` (same callback form as `holded`), name `calcom.monei.com` in the comment at :13, add `calcom` to the README sentence at :648
- [x] add the `calcom` rows to the per-client tables in `tests/connect.test.ts`, as the `holded` rows
- [x] run the tests and open the PR. A person releases it; Task 16 waits for that release: https://github.com/MONEI/monei-node-sdk/pull/36

### Task 6: Show `calcom` keys in the dashboard
**Repo:** private.

- [x] the MONEI dashboard names a key of this connector "Cal.com" (merged 2026-12-22)

It must reach production before the first live `calcom` key exists.

### Task 7: Scaffold MONEI-Calcom from MONEI-Holded

**Files:**
- Create: the root files from Holded:
  - `package.json`, `pnpm-workspace.yaml`
  - `tsconfig.base.json`, `vite.config.ts`
  - `Makefile`, `Dockerfile`, `compose.yaml`, `buildspec.yml`
  - `LICENSE` (MIT), `CONTRIBUTING.md`, `.gitignore`
- Create: `service/` and `e2e/` skeletons, `service/serverless.yml`, `service/src/env.ts`, `service/test/unit/env.test.ts`

- [x] **copy as is**, then rename: `crypto/`, `db/table.ts`, `db/locks.ts`, `db/conflicts.ts`, `session.ts`, `deadline.ts`, `http/writeGuard.ts`, `http/page.ts`, `monei/`, `entries/serveConfigUi.ts`, and their tests
  - In `crypto/secrets.ts:45`, rename the HKDF info to `calcom-monei/session`.
  - In `session.ts:5`, rename the cookie to `__Host-calcom-session`.
  - In `db/locks.ts`, rename the entity `InvoiceLock` and the parameter `invoiceId` to a plain lock key.
- [x] **copy and trim:**
  - `scripts/init-env.mjs`, `scripts/check-release-tag.mjs`, `.env.example`, `.github/workflows/`: the CI of the new repo
  - `http/respond.ts`, `log.ts`: drop the `holded/schemas.ts` import and the Holded branch (Task 8 adds the Cal.com mapping)
  - `db/connectStates.ts`: drop `holdedKey` (Task 9 adds `kind`)
  - `db/payments.ts`: `invoiceId` → `uid` (Task 12 adds the rest)
  - `language.ts`: `invoiceLanguage` → `bookingLanguage`
  - `db/connections.ts`: keep `Mode`, `modes`, `connectionIdSchema`, `RETENTION_MS`, `MAX_RETENTION_MS`, `moneiAccountId`; drop the Holded key fields and the `ACCT#` guard
  - `handlers/context.ts`: drop `openHoldedFor`
  - `handlers/session.ts`: keep `requireSession` only; drop `holdedChecks` and the key sign-in
  - `handlers/connection.ts`: keep `readConnection` only, with no Holded fields
  - `handlers/sweep.ts`: keep the loop over connections; the per-row work and the purge are stubs (Tasks 11 and 12 fill them)
  - `entries/router.ts`, `entries/lambda.ts`, `entries/node.ts`, `entries/http.ts`: only the routes of the kept handlers
  - `test/integration/localTable.ts`, `test/integration/apiServer.ts`: drop the invoice and Holded imports
- [x] **do not copy:**
  - `connect/` (Task 16 adds it; the `calcom` client needs the Task 5 release to typecheck)
  - `money.ts` (Holded decimal strings; Task 11 formats minor units)
  - `holded/`, `booking/`, `connection/`
  - invoices, treasuries, `payLink.ts`, the pay pages, the Holded webhook
  - the tests of these files (`errors.test.ts`, `money.test.ts`, `repositories.test.ts` and the like)
- [x] rename to `calcom-monei` everywhere else: the service, table `calcom-monei-${stage}`, SSM key `/calcom-monei/${stage}/encryption-key`, domain env, user agent
- [x] `db/table.ts` and `serverless.yml` declare the same indexes: `conns`, `due`, `check` (drop `approved`). `serverless.yml`:
  - functions `http` and `sweep` (`rate(5 minutes)`, `timeout: 240`)
  - IAM for the table, the encryption key and the SSM parameter `/calcom-monei/${stage}/calcom-client-secret`
  - Holded's `critical` filters and alarm
  - CloudFront as Holded
- [x] `env.ts` adds:
  - `CALCOM_CLIENT_ID`. The client secret has a fixed SSM name, as the encryption key; `CALCOM_CLIENT_SECRET` is for `STAGE=local` only
  - `PUBLIC_BASE_URL` is an origin: a path is refused, because the deployed stack routes only `/api/*` to the app
  - `CALCOM_API_URL` (default `https://api.cal.com`), `CALCOM_APP_URL` (default `https://app.cal.com`)
  - `DEADLINE_MINUTES` (default 120; any other value is refused when `STAGE` is `prod`)
- [x] test `env.test.ts`: `DEADLINE_MINUTES=15` with `STAGE=prod` throws; with `STAGE=dev` it is accepted. Bug caught: a lowered dev value in prod gives real bookers 15 minutes to read a mail and pay
- [x] `pnpm lint`, `pnpm typecheck`, `pnpm test` pass

### Task 8: Cal.com API client

**Files:**
- Create: `service/src/calcom/client.ts`, `service/src/calcom/schemas.ts`, `service/src/calcom/errors.ts`
- Modify: `service/src/http/respond.ts`, `service/src/log.ts`
- Create: `service/test/unit/calcom/client.test.ts`, fixtures under `service/test/fixtures/calcom/` (from the spike, or spec examples named `*.spec.json`)

- [x] interface: `createCalcomClient({tokens, deadline, refreshTokens})` with:
  - `exchangeCode`, `getMe`
  - `listEventTypes`, `getEventType`, `patchEventType`
  - `createEventTypeWebhook` (body `active: true`, `subscriberUrl`, `triggers`, `secret`), `listEventTypeWebhooks`, `deleteEventTypeWebhook(eventTypeId, webhookId)`
  - `getBooking`, `listUnconfirmedBookings` (event type ids, `afterCreatedAt`; `cal-api-version` as the spec requires for `GET /v2/bookings`, default `2026-05-01` on 2026-12-21), `confirmBooking`, `declineBooking`

  As built: `createCalcomClient({baseUrl, tokens, deadline, refreshTokens})` has every method but the token calls. `createCalcomOauth({baseUrl, clientId, clientSecret, deadline})` has `exchangeCode` and `refreshTokens`. Code outside `calcom/` opens neither itself: see Task 9.
- [x] every call sends its `cal-api-version`: bookings `2026-02-25`, event types `2026-06-12`, webhooks none. Responses are parsed with zod
- [x] a 401 calls `refreshTokens` once, then retries once. Errors:
  - `reconnect`: only `invalid_grant` from the token endpoint
  - `retryable`: 429, 5xx, timeout, a held token lock
  - `refused`: other 4xx, with the status
  - `notFound`: 404 of a booking, an event type or a webhook; from the token endpoint a 404 is `retryable`
- [x] `respond.ts` and `log.ts` map `CalcomError`: `retryable` → 503, `reconnect` → 409 with a reconnect message, `refused`/`notFound` → 502
- [x] test: each method sends the version and path from the spec, as literals; `deleteEventTypeWebhook` uses `/webhooks/{webhookId}`. Bugs caught: an old endpoint version with another schema; the merchant's own webhooks deleted
- [x] test: a 401, then a refresh, retries once with the new token. An `invalid_grant` refresh gives `reconnect`; a 5xx from the token endpoint gives `retryable`. Bugs caught: endless retries; a Cal.com blip that forces the merchant to sign in again
- [x] test: 403 gives `refused`, 429 `retryable`, 404 `notFound`. Bug caught: a missing scope retried forever
- [x] run the tests

### Task 9: Cal.com OAuth sign-in and connections

**Files:**
- Create: `service/src/handlers/calcomOauth.ts`, `service/src/calcom/tokens.ts`
- Modify: `service/src/db/connections.ts`, `service/src/db/connectStates.ts`, `service/src/entries/router.ts`
- Create: `service/test/integration/calcom-oauth.test.ts`, `service/test/integration/tokens.test.ts`

- [x] `connectStates` gets `kind: "calcom" | "monei"`. `consume(state, kind)` refuses another kind. The `calcom` kind stores neither mode nor verifier. The nonce cookie name carries the kind
- [x] `GET /api/oauth/calcom/start`: a single-use `calcom` state, a nonce cookie with `SameSite=Lax` (Holded `connect/service.ts:25`), then a redirect to Cal.com's authorize URL with the scopes
- [x] `GET /api/oauth/calcom/callback`:
  1. consume the state, check the nonce, exchange the code, call `getMe`
  2. no `CALUSER#`, or a `CALUSER#` whose `CONN#` is gone: create the connection, a new webhook secret and `CALUSER#` in one transaction
  3. `CALUSER#` with its `CONN#`: replace the tokens, bump `tokensVersion`, set `status: active`, clear `disconnectedAt`, on the condition that `purgingAt` is absent
  4. set Holded's session cookie
- [x] `calcom/tokens.ts`: `refreshTokens(connectionId)` as Technical Details › Locks. An `invalid_grant` sets `status: needs_reconnect`. As built: it is internal. Callers use `ctx.openCalcomFor(connection, deadline)`, a client that refreshes and stores the tokens on a 401, and the sign-in uses `ctx.openCalcomOauth(deadline)`. An `invalid_grant` on a code exchange marks no connection
- [x] test: a callback with a missing, forged, second-use or expired state, a nonce that does not match, or a `monei`-kind state is refused and stores nothing. Bug caught: login CSRF; one flow consuming the other's state
- [x] test: two concurrent callbacks for one Cal.com user end with one connection and one webhook secret, and both sessions point to it. Bug caught: duplicate connections; a webhook signed with a lost secret
- [x] test: a sign-in on a `needs_reconnect` connection and on a disconnected one keeps the `connectionId`, sets `active` and clears `disconnectedAt`. A sign-in after a purge (`CALUSER#` left, `CONN#` gone) creates a new connection. A sign-in while `purgingAt` is set changes nothing and shows the "try again" page. Bugs caught: slots held and refunds lost after a new sign-in; a merchant locked out after a purge
- [x] test (`tokens.test.ts`): two concurrent refreshes make one token-endpoint call. Both callers end with the new pair, and `tokensVersion` goes up by one. A holder that does not finish within 1 s gives `retryable` to the waiter, not `reconnect`. Bug caught: a spent rotated refresh token, or a slow holder, puts the connection in `needs_reconnect` for no reason
- [x] test: an `invalid_grant` refresh sets `needs_reconnect` on `CONN#`. Bug caught: a revoked grant never shown to the merchant
- [x] run the tests

### Task 10: MONEI key and booking records
**Files:**
- Create: `service/src/connection/moneiKey.ts`, `service/src/db/bookings.ts`
- Modify: `service/src/db/payments.ts`, `service/src/handlers/connection.ts`, `service/src/entries/router.ts`
- Create: `service/test/integration/monei-key.test.ts`

- [x] `db/bookings.ts` and `db/payments.ts`: the `BK#` and `PAY#` records with `markSeq`, the `due` and `check` index keys, the unlocked marks (each also increments `CONN#.keySeq`, refused while `purgingAt`), and `hasOpenRows(connectionId)` (Technical Details › Records)
- [x] `db/conflicts.ts`: split the two cases and retry `TransactionConflict` (Technical Details › Locks). Holded treats them as one
- [x] test: 5 parallel marks and creates on different bookings of one connection all succeed, and `keySeq` goes up by 5. Bug caught: a good payment cancelled, or a mark answered 500, because another booking was written at the same moment
- [x] `attachMoneiKey(connectionId, key, mode)`:
  1. `verifyMoneiKey` gives the account id
  2. a key of another `moneiAccountId` or mode is refused while `hasOpenRows`
  3. store the key, the mode and `moneiAccountId`, on the condition that `keySeq` is the value `hasOpenRows` returned
  
  Connect with MONEI (Task 16) uses it too.

  As built: `attachMoneiKey(ctx, {connectionId, moneiKey, mode}, deadline)` returns `{refusal}` with the refusal to show (`{status, error}`), or `{hasOlderKey}` when the key is stored: whether the save replaced a key. A MONEI outage is thrown. `hasOpenRows` is `connections.readOpenRows(connectionId)`, which returns `{connection, hasOpenRows}` with the connection as it was before the check.
- [x] `PUT /api/connection/key` (session, `writeGuard`) takes a pasted `pk_live_`/`pk_test_` key. `GET /api/connection` returns the status, the mode and whether a key is set
- [x] test: a key of another account is refused when a `confirmed` booking with a future `start` exists, and also when only a `PAY#` is `refunding`. In both cases the stored key is unchanged. The same account with a new key is accepted. A key of another account is accepted when the only bookings are `confirmed` rows past `start` that left `check`. Bugs caught: refunds and late callbacks read with the wrong MONEI account; a key change blocked for good by old bookings
- [x] test: a key that MONEI refuses stores nothing. Bug caught: a connection that looks ready but fails every payment
- [x] test: a booking written and `keySeq` bumped between the `hasOpenRows` read and the key write makes the key write fail, and the stored key is unchanged. `hasOpenRows` reads the base table, so a row whose GSI entry has not appeared yet still counts. Bug caught: a paid booking read with the new account's key, declined, the money kept
- [x] run the tests

### Task 11: Event type setup and drift check

**Files:**
- Create: `service/src/eventTypes/eventTypes.ts`, `service/src/eventTypes/priceLine.ts`, `service/src/db/eventTypes.ts`
- Modify: `service/src/handlers/sweep.ts`
- Create: `service/test/integration/event-types.test.ts`

- [x] interface (`ctx.eventTypeSetup`): `listEligible(connection, deadline)`, `enable({connection, eventTypeId, settings}, deadline)`, `disable({connection, eventTypeId}, deadline)`, `sweep({connection, eventTypeId}, deadline)`. The restore and the drift check are internal: `sweep` works by the status of the locked row, because the indexes lag.
  - Eligible = from `GET /v2/event-types`, with `seats` off, no `recurrence`, `ownerId` = the connection's Cal.com user, no other payment app (the rule under Pre-work › Other payment app), and an email booking field that is required and not hidden (a phone-only type has no mailbox for the link).
  - A refused type carries its reason.
- [x] settings validation:
  - integer `amount` > 0
  - `currency` one of EUR, USD, GBP, CHF, SEK, DKK, PLN: the two-decimal currencies that MONEI takes
  - methods only from card, Bizum, Apple Pay, Google Pay; Bizum only with `EUR`
  - `paymentMethods` not empty
  - `refundHoursBefore` null or an integer 0-720
- [x] `enable` (under the `et#` lock) is refused with no MONEI key, and on a connection that was disconnected meanwhile. Otherwise, on a type that is not on yet:
  1. write `ET#` as `enabling` (in `due`) and save `original` once (absent → written; present → kept); `enabledAt` as Technical Details › Records
  2. PATCH:
     - `confirmationPolicy {type: "always", blockUnconfirmedBookingsInBooker: true, allowHostCalendarConfirmation: false}`
     - the description with our price line: a plain line `MONEI · <price> · <you get the payment link by email; pay within 2 hours>`, in the connection's locale (es, ca, en, fr, pt, fallback en). Our line is `MONEI · <price> · ` plus one of our five fixed texts, and only that part of a line is replaced or removed: text around it, bold marks and CRLF are the merchant's
  3. list the type's webhooks; keep one working webhook with our `subscriberUrl`, else create it
  4. set `ok`
  
  A handled failure of step 2 or 3 undoes step 2 and deletes `ET#`; when the undo fails, `ET#` becomes `restoring`. An `enabling` row left by a crash or a timeout is finished by the sweep, which runs steps 2-4 again (each is idempotent). `enable` on a `restoring` type runs the full steps 1-4 again (a failed restore may already have reset the policy). It lists the waiting bookings first, and then reads the type again.
- [x] `enable` on a type that is on (`ok` or `broken`) changes its settings: it checks the webhook, writes the new price line, and saves the new settings last. A booking can come at any moment and takes the settings of the row, so the row gets a new price only when Cal.com shows it. Existing bookings keep their snapshots. A refusal by Cal.com never turns payments off: the row stays as it was, the refusal is thrown, and the next sweep repairs the type with the old settings. After a PATCH with no answer we read the type: when it shows the new price, the change worked. Otherwise the row keeps the old settings, the failure is thrown, and the next sweep puts the old price line back. So `PUT /api/event-types/:id` (Task 15) calls one method
- [x] `disable` sets `ET#` to `restoring` (in `due`) with `releasedAt`, then runs `restore`:
  - set the original policy back (`{disabled: true}` when it was off)
  - then list the type's bookings that wait for confirmation, with the scan's pagination but its own range (`afterCreatedAt` = `enabledAt`, not `lastScanAt`), and create the missing `BK#` rows of the bookings made up to `releasedAt` from this `ET#`, also while it is `restoring`. They get their link and deadline as usual
  - read the type again and remove only our price line: the list takes time, and the merchant can save another text meanwhile
  - delete our webhooks by id, only after that list is complete and each booking of our chains in it has a row (a rescheduled one gets it from the run of its earlier row, so the restore ends in a later sweep). One that is already gone counts as deleted
  - delete `ET#` (or set `stopped`, when drift started it)
  
  This order matters: with the policy restored first, no new booking waits for us after the list. A booking made after `releasedAt` is the merchant's, whatever the policy was at that moment. A failed step keeps `restoring`. A type that is gone counts as restored.
- [x] the drift check re-reads the type and compares only our fields: policy (a missing `allowHostCalendarConfirmation` means `false`), price line, our webhook (`listEventTypeWebhooks`). It also copies a changed `title` to `ET#`, and runs `restore` on a type that is no longer eligible, which then ends `stopped` with the reason, not deleted. Its open bookings keep their snapshots.
  - It re-applies what it can.
  - It marks `broken` with a reason when Cal.com refuses a read or a change, and clears `broken` when the type is right again.
  - It finds our price line by content and never adds a second one.
  - Extra webhooks with our `subscriberUrl` (a create that timed out and then landed): keep the first one that is active with all our triggers and delete the others. The row stores no webhook id.
  - A type that is gone ends `stopped` with the reason `deleted`, with no `critical`. One 404 is a failed try, never `broken`.
- [x] the sweep calls `sweep` for each `ET#` row: `enabling` → finish the setup, `restoring` → restore, `ok` and `broken` → drift check. On a disconnected connection, `enabling`, `ok` and `broken` → restore
- [x] test: enable, a merchant edit of the description, then disable gives back the original policy and keeps the edit, with no price line. Bug caught: merchant text erased, or confirmation left on
- [x] test: enable, drift re-apply, new settings, then disable restores the **original** policy. Bug caught: `original` overwritten with our own values
- [x] test: a crash after the PATCH (row left `enabling`) and a webhook create that succeeds at Cal.com but times out locally are both finished by the next sweep, with exactly one webhook of ours. Bugs caught: a type holding slots with no webhook; a duplicate webhook that double-processes events
- [x] test: a webhook create failure leaves the type as before with no `ET#`. With the undo also failing, `ET#` is `restoring`, and the next sweep restores it. Enable on a `restoring` type whose policy the failed restore already reset runs the full setup again and ends with confirmation on and our webhook, and the sweep then does not restore it. Bugs caught: a type that holds every booking with nobody to decline them; a re-enabled type turned off by the sweep
- [x] test: drift re-applies a turned-off confirmation, treats a missing `allowHostCalendarConfirmation` as `false` (no PATCH), recreates a deleted webhook, keeps exactly one webhook when a late duplicate exists, keeps one price line over two runs, and clears `broken` when fixed. A type that got a price in another payment app is restored and ends `stopped`: no confirmation, no webhook of ours, and a new booking gets no row (that last part: Task 12, row 2). Enabling it again when eligible works. Bugs caught: free bookings; a PATCH every hour for nothing; a cancel webhook lost in silence; a growing description
- [x] test: the PATCH of a disable works but gives no answer, and a booking comes before the next sweep, the next disable or the next enable: it gets no row, and an earlier one does. The same for a booking after a disconnect that found the `et#` lock held. Bug caught: a link and a decline for a booking that the merchant answers by hand
- [x] test: a seated, a recurring, a payment-app, a phone-only type and a type of another owner are not eligible. `enable` refuses them, and a connection with no MONEI key, with a reason. Bug caught: a double charge, or bookings that cannot be paid and are all declined
- [x] test: settings are refused with amount 0, a currency outside the list (BRL, JPY, JOD), Bizum with `USD`, Multibanco, empty methods, or `refundHoursBefore` -1, 721 or 1.5. Bug caught: a type where every payment fails with a MONEI 400
- [x] test: drift that finds the `et#` lock held by a disable does nothing, and after the restore the type has no confirmation and no `ET#`. A `restoring` type on a disconnected connection is restored by the sweep with the kept tokens. Bugs caught: drift turning confirmation back on after a restore; a type left holding bookings after disconnect
- [x] run the tests

### Task 12: bookingPayments: booking, payment, confirm, cancel, refunds, purge

**Files:**
- Create: `service/src/bookings/bookingPayments.ts`
- Create: `service/src/bookings/decide.ts`, `service/src/bookings/messages.ts`, `service/src/connection/purge.ts`
- Modify: `service/src/monei/client.ts` (add `refundPayment` and `sendPaymentLink`), `service/src/db/bookings.ts`, `service/src/db/mailLimits.ts` (create), `service/src/db/payments.ts`, `service/src/db/connections.ts` (purge, `commitWork`), `service/src/db/eventTypes.ts` (the enabled types, for the scan), `service/src/handlers/sweep.ts`
- Create: `service/test/integration/booking-payments.test.ts`, `service/test/integration/sweep.test.ts`

- [x] interface (the deep module):
  - `onBookingChanged(connectionId, uid, {isCancel}, deadline)`: any Cal.com webhook, on a known or a new uid. `isCancel`: the trigger is `BOOKING_CANCELLED` or `BOOKING_REJECTED`
  - `onMoneiResult(connectionId, paymentId, deadline)` → `unknown_connection` | `unknown_payment` | `accepted`. It needs no order id: the payment is read again, and its `orderId` must be a booking of the `PAY#` row's chain
  - `onReturn(connectionId, uid, deadline)` and `onRetry(connectionId, uid, deadline)` → `PayPage`: the page to show, with a URL for the booking and for the payment
  - `runBooking(connectionId, uid, deadline)`, `runPayment(connectionId, paymentId, deadline)`: the sweep owns the lists, the kinds of rows and the time budget
- [x] interface of `bookings/claims.ts`, which finds the bookings of ours without a row, takes no lock and reads no payment:
  - `scan(connectionId, deadline)` → the keys of the rows that are due now
  - `claimWaiting({connection, eventType}, calcom)`: the list step of `restore`
  - `claim(connection, booking, calcom)` and `findFields(connection, booking)`, for `bookingPayments`
  
  The row 7 rule is in one function, `saveAcceptedUnpaid`: each path that finds an accepted, unpaid booking ends there.
  
  It applies the read order, the state matrix (rows 1-3, 5-9, 11-15, 17-24), the refunds, the back-off, and the locks, unlocked marks, `markSeq` and `keySeq` conditions from Technical Details. Rows 4, 10 and 16 are Task 13.
- [x] `connections.commitWork` takes several rows and an optional condition on the connection's `moneiAccountId` and `mode`. It returns `written`, `account_changed` or the positions of the rows whose condition failed, and throws when the connection is gone, disconnected or being purged
- [x] `createPayment` in `bookingPayments.ts` records the payment on the booking: `BK#.paymentId`, the `PAY#` row, the `MAIL#` counters and `keySeq` in one transaction (Create order, step 3). Bug caught by the key change race test below
- [x] a failed Cal.com or MONEI call on a `BK#` or `PAY#` row logs `warning`, as on `ET#` rows (Technical Details › Alarms)
- [x] the list of enabled types for the scan is a consistent Query on the connection's partition by the `ET#` prefix (`rowPrefixes`), never the lagging indexes
- [x] the sweep routes `BK#` and `PAY#` rows, runs `due` before `check` with 20 rows each, and implements the missed-booking scan and the purge (Technical Details › Records and Sweep)
- [x] each run under a `chain#` lock reads the connection again (`connections.get`) before it decides or opens Cal.com or MONEI, as `runLocked` in `eventTypes.ts` does: the sweep lists the connections once, minutes earlier. A connection that is gone or has `purgingAt` is left alone
- [x] add the list step to `restore` (Task 11 › `disable`; modify `service/src/eventTypes/eventTypes.ts`)
- [x] test: a booking made just before disable, with its webhook lost or delivered while the type is `restoring`, and one made days ago that every scan missed, get their row, link and deadline; when the list call fails, our webhook and `ET#` stay and the next sweep goes on. Bug caught: a slot held with no link and no decline after the merchant turns MONEI off
- [x] tests, one per matrix row. Each names its row and its bug:
  - [x] row 1+2: `BOOKING_REQUESTED` with no usable `ET#`, a booking of another connection, and a pending booking made before `enabledAt` (found by the scan) create no row, no payment and no mail. A booking made while the type is `broken`, and one whose webhook was lost before a second `enable`, get the link. Bugs caught: a free booking declined; old bookings billed when a merchant turns MONEI on
  - [x] row 1+23: two concurrent `BOOKING_REQUESTED` deliveries, and the webhook with the scan, give one row, one payment and one mail. `BOOKING_REJECTED` before `BOOKING_REQUESTED` gives none. Bugs caught: two charges; a bill for a rejected booking
  - [x] row 23, content: the link request has `channel: EMAIL`, the attendee's email and language; `createPayment` gets no `customer.name` and no phone. A booker name and a booking title with a sentence and a link in them appear in neither request. `expireAt` is the literal Unix seconds of the deadline. The titles `Dr.Smith/Dr.Lee` and `https://x.es` are replaced, `acme.com` stays. Bugs caught: unverified text in a MONEI mail; every payment of a type refused for its title, or for milliseconds
  - [x] row 23, failure: the link call times out; the next sweep sends the same payment's link and makes no second payment. A payment created but not mailed (the process stopped) that reads `EXPIRED` in the next run is replaced and its link sent, with the counters unchanged. `createPayment` that answers `FAILED`, or 400, makes no link call and keeps the reason on the row; so does a 4xx of the link call. A booking the host accepts before the link is sent still gets it. 15 minutes without a link logs `critical` once on a live connection and never on a test one. Bugs caught: two payments for one booking; a booker declined who never got a link, with nobody told
  - [x] row 23, slow APIs: the Cal.com read and `createPayment` take 6 s each; the webhook answers 200 within 15 s with no link call in that request, and the sweep sends the link. Bug caught: Cal.com times out, delivers four times and drops the event
  - [x] row 24: the 21st booking of one address in a day (`Ana+1@…` and `ana+2@…` count as one) and the 101st of a connection are declined with no payment and no mail (when the host has already accepted, the row ends `confirmed_unpaid`); the 101st and 102nd log one `critical` together. A second connection still sends, the next UTC day works again, and a test connection sends the 21st. A link that timed out as the 100th is sent again, not declined. Bugs caught: too many mails to one address; one busy merchant blocking the others; a booking declined with a live payment
  - [x] deadline: a booking first seen by the scan 3 hours after it was made has a full 2 hours; one that starts in 40 minutes is due at its `start`. Bugs caught: a booker declined before the mail arrives; a slot held past the meeting
  - [x] row 3: a `SUCCEEDED` result while the lock is held puts the `PAY#` in `due`, and the next sweep confirms the booking. Bug caught: a paid booking left unconfirmed until the deadline
  - [x] rows 5/17 with a paid race: the booking reads `cancelled` while the current payment is already `SUCCEEDED` (callback held). The payment ends `refunding`, not `closed_unpaid` with the money kept. Bug caught: a paid booking closed as unpaid and never refunded
  - [x] row 5: a pending booking cancelled by the booker ends `closed_unpaid`, with the payment cancelled and no decline call. A cancel that MONEI refuses reads the payment again. A booking cancelled between our read and the decline is not declined. Bug caught: our decline turns `cancelled` into `rejected`
  - [x] row 6: a booking whose link was sent and never paid is declined after the deadline, also on a disconnected connection. A booking that reads `awaiting_host` is declined the same way. Bug caught: a slot held forever
  - [x] row 6 race: the sweep declines while a `SUCCEEDED` callback lands. The end is `confirmed`, or `closed_unpaid` with the payment `refunding`, never `confirmed_unpaid`. Bug caught: a paid booking left declined
  - [x] row 7+15: a decline refused because the host accepted gives `confirmed_unpaid`; a later `SUCCEEDED` gives `confirmed` with no refund. Bug caught: a refund of a booking the host accepted and the booker paid
  - [x] row 8: a duplicate `SUCCEEDED`, and a callback racing the sweep, end `confirmed` with one confirm call, also when Cal.com answers "already confirmed". Confirm OK, then a read-back of `cancelled`: the payment goes `refunding` with `critical`. Bugs caught: a paid, confirmed booking refunded; money kept for a cancelled booking
  - [x] row 9: the host accepts by hand before the deadline, then the payment succeeds: `confirmed` with no confirm call. Bug caught: a confirm 4xx raised as an error
  - [x] row 11: `SUCCEEDED` on a cancelled or rejected booking refunds in one transaction with the `BK#` write, and never calls confirm. Bug caught: a confirm that revives a cancelled booking
  - [x] row 12: a `rejected` booking refunds, once for a duplicate `BOOKING_REJECTED`. A cancel one hour before `start` with `cancelledByEmail` = the host's email follows rows 13 and 14: no refund under a 24 h rule. Bugs caught: a double refund; a refund decided by who cancelled
  - [x] row 13+14: with a 24 h rule, a cancel exactly at `start` − 24 h refunds and one minute later does not. With no rule, a cancel a week before does not refund. With 0, a cancel one minute before `start` refunds. Bugs caught: off-by-one; an absent rule read as 0
  - [x] row 13 timing: a booker cancel inside the cutoff whose webhook finds the lock held, read by the sweep after the cutoff, still refunds (the cancel time is `updatedAt` or `webhookAt`, not the read). `webhookAt` inside the cutoff with an `updatedAt` already past it refunds; with neither, the read time counts. An `updatedAt` that moves after our first read changes nothing. Bug caught: an in-time cancel refused because our sweep was late
  - [x] row 13 snapshot: the merchant turns the rule off after the booking; a booker cancel inside the old rule still refunds. Bug caught: refund terms changed after payment
  - [x] row 17: a `confirmed_unpaid` booking cancelled ends `closed_unpaid` with no refund call. Bug caught: a refund of money never paid, ending `refund_failed`
  - [x] row 18: the first read after `start` sees a `rejected` booking and refunds; an unchanged booking leaves `check`. Bugs caught: a last-minute change never refunded after the webhook was deleted; a sweep that grows forever
  - [x] row 19: "Try again" replaces a payment that ended; if the old one still succeeds while the new row is `confirmed` and the lock is held, the old payment is refunded. A late `SUCCEEDED` on a `closed_unpaid` chain is refunded and confirm is never called. At the deadline of a `pending` row, a replaced payment whose own row waits for its next try confirms the booking when it is paid, and stops the decline while its read fails or MONEI still processes it. One that is gone stops it only until then. On a `confirmed_unpaid` row, a replaced payment that succeeds confirms the booking with no refund. Bugs caught: a double charge kept; a declined booking revived; a paid booking declined; the money of an accepted booking given back
  - [x] row 20: a second `SUCCEEDED` callback on a `cancelled_kept` booking takes the `PAY#` out of `due` with no refund POST. Bug caught: money the refund rule lets the merchant keep refunded by a replayed callback
  - [x] rows 21+22: 25 `FAILED`/`EXPIRED` callbacks on one connection all leave `due` over two runs, and a `pending` row behind them is declined by the second run. A payment that ended unpaid and then succeeds, with its callback lost, is refunded by the read 1 hour later, and until that read a key of another account is refused. An attempt that reads `PENDING_PROCESSING` at that read is read again, and refunded when it succeeds later. The same for an attempt that `EXPIRED` with no callback and was replaced by "Try again". Bug caught: failed attempts filling the 20-row cap for good, so no decline, confirm or refund runs
  - [x] unseen cancel: a cancel webhook in time, a read that shows the booking as accepted, and then a cancel dated after the cutoff: refunded, also when the start came in between. When the booking is gone instead: no refund, `paid_booking_gone`. Bugs caught: an in-time cancel kept by the merchant; a refund that no read supports
  - [x] `webhookAt`: a `BOOKING_REQUESTED` webhook sets no `webhookAt`; a confirmed booking that still read as accepted an hour after it, cancelled by the booker after the cutoff, does not refund. Bug caught: an old webhook time used as the cancel time, so a late cancel refunds
  - [x] read with no change: a stray webhook on a `confirmed` row, then a read that finds nothing new, puts the row back on its `check` time; on a `pending` row, back in `due` at `deadlineAt`. A later cancel whose webhook was lost is still found. Bugs caught: a row that leaves both indexes and never gets its refund; a pending row never declined
  - [x] return and retry, by payment: `EXPIRED` 20 minutes after the mail shows "Try again", and it makes a new payment; `PENDING` shows "Pay" to the **current** payment, also when the booker fails, tries again, leaves, and opens the first mail; `PENDING_PROCESSING` shows the processing page. `/retry` on `confirmed_unpaid`, `cancelled_kept` and `cancelled_refunded` creates nothing. Bugs caught: a booker with time left who cannot pay; a payment for a cancelled booking
  - [x] return and retry: to a `paid`, `confirmed` or `closed_unpaid` row, to a `pending` row past `deadlineAt`, or on a `needs_reconnect` connection, `/retry` creates no payment and returns the booking URL, the closed page or the paused page. With the lock held three times, it shows the processing page and creates nothing. Bugs caught: a reload that charges again; a 500 on a busy row
  - [x] refunds: a `refunding` payment already `REFUNDED` ends `refunded` with no POST. A partly refunded payment gets the remainder. 409, 429 and 5xx stay `refunding`. 401 stays `refunding`, with `critical` only when connected. The third 400 ends `refund_failed` with `critical`. Bugs caught: a double refund; a temporary error that ends terminal
  - [x] callback checks: an unknown `paymentId` makes no MONEI call. A `SUCCEEDED` payment whose `accountId`, `livemode`, `amount`, `currency` or `orderId` does not match changes nothing. Bug caught: a payment made elsewhere confirms the booking
  - [x] key change race: the key or mode changes between `createPayment` and the `PAY#` transaction; the condition fails, the new payment is cancelled and no `PAY#` is written. Bug caught: a payment under an account the connection no longer reads
  - [x] mark race: a callback marks a closed `PAY#` while `hasOpenRows` is between Query pages, and also after it returns but before the key write (or the purge's `purgingAt` write); the `keySeq` condition fails, and the key and the rows stay. A callback during `purgingAt` answers 500 with `critical`. Bugs caught: a refund owed to the old account after a key swap; a refund deleted by the purge
  - [x] cancel refused, then `PENDING_PROCESSING`: rows 5, 6 and 17 do not close or decline, and the row backs off. Bug caught: a booking declined while its payment is still being processed
  - [x] create timeout: `createPayment` times out. No `PAY#` is written and no mail is sent. The orphan payment expires at `expireAt`. The next sweep makes a new payment for the same booking and sends one mail. Bug caught: a booking stuck on a payment nobody can pay
  - [x] paid statuses: a payment the merchant partly refunded before our first read (`PARTIALLY_REFUNDED`) counts as paid: confirmed, never declined. `PENDING_PROCESSING` at the deadline is not declined and backs off. Bug caught: a booking declined while the merchant holds money
  - [x] `markSeq`: a cancel webhook marks a row after the sweep's booking read and before its write; the write fails its condition, and the next run refunds. Bug caught: a lock holder's stale write erasing the mark, on the last post-start read removing all future work
  - [x] missed booking: `BOOKING_REQUESTED` never delivered; the scan finds the pending booking on the second page of results (the first page is full), creates the row and sends the link. When page 2 fails, `lastScanAt` does not advance. Bugs caught: a slot held forever and a booker with no link after a lost webhook; bookings past page 1 never scanned
  - [x] lost webhook: a cancel inside the refund window, never delivered, is found by the check and refunded, also on a disconnected connection. Bug caught: the booker's money kept
  - [x] rows 17a, 17b and 22a: one 404 of a booking or a payment ends no row and raises no alarm, and a read that finds it starts the hour again. After the hour: a pending booking ends unpaid, a paid one is refunded, a confirmed one is refunded only with a recorded cancel in time, a payment to refund ends `refund_failed`, and a payment whose money was not decided about raises `payment_gone`. Bugs caught: a late payment kept beside a new one; an in-time cancel never refunded; both without a word to anybody
- [x] sweep tests (`sweep.test.ts`):
  - [x] 20 `due` rows run before the `check` rows, and every `check` row runs while there is time. Bug caught: re-reads that use up the run and delay declines and refunds
  - [x] `needs_reconnect` with a `pending` row and a `refunding` `PAY#`: the refund POST is made, no Cal.com call, `critical` once a day. Another connection in the same run is processed. A confirmed booking that is gone stays in `check` until its start, with one `critical`. Bugs caught: refunds stuck until the merchant signs in again; one merchant blocking all; an endless alarm
  - [x] a `paid` row older than 1 hour logs `critical` once over two runs. Bug caught: a silent stuck booking, or an alarm every 5 minutes
  - [x] back-off after the deadline: 20 expired rows whose payment is `PENDING_PROCESSING`, and one `refunding` `PAY#` behind them: the refund is made by the second run. Bug caught: blocked rows written back at their old deadline, always first in line
  - [x] stalled worker: worker 1 creates payment A and stalls past its lease; worker 2 creates B and sends its link; worker 1 resumes. `paymentId` stays B, A is cancelled, and paying B confirms the booking. Bug caught: a paid booking refunded and declined
  - [x] lease: a link call that hangs is aborted before the lock lease ends; a second worker that waits for the lock then sends the only recorded link. Bug caught: two workers on one chain
  - [x] back-off: a `needs_reconnect` connection with 25 `BK#` rows in `due` and one `refunding` `PAY#`: the `BK#` rows move to their back-off times, and the refund is made by the second run at the latest. Bug caught: stuck rows taking the cap so refunds never run
  - [x] alerts per kind: a refund `refunding` for over 1 hour logs `critical` once, also after a disconnect; when it then ends `refund_failed`, that logs `critical` too. A MONEI 401 logs once per day over two runs on one day. Bug caught: a second alarm swallowed by the first
  - [x] a Lambda that stops right after the write: each kind of alarm that goes with a saved state was logged before it. Bug caught: a refund given up, or a paid booking gone, and nobody knows
  - [x] purge, one test each: inside `RETENTION_MS` no purge; past it with a `PAY#` `refunding`, or an `ET#` `restoring`, no purge; past `MAX_RETENTION_MS` with a `pending` `BK#` that has a live `PENDING` payment, `critical` once and no purge; a sign-in after `purgingAt` is set changes nothing and the purge completes; past `RETENTION_MS` with only a `confirmed` row past `start` (no index key) and a `cancelled_refunded` row, the `CONN#` partition and `CALUSER#` are deleted. Bugs caught: a key deleted before the refund it owes; a reused connection deleted under the merchant
- [x] run the tests

### Task 13: bookingPayments: reschedule chain

**Files:**
- Modify: `service/src/bookings/bookingPayments.ts`, `service/src/bookings/decide.ts`, `service/src/db/bookings.ts`, `service/src/db/payments.ts`, `service/test/integration/calcomBookings.ts`
- Create: `service/test/integration/reschedule.test.ts`

- [x] add rows 4, 10 and 16 and the walk back along `rescheduledFromUid` (Technical Details). Every move takes the chain lock. It writes the old row `moved` with `movedTo`, creates the new row and moves `PAY#.uid` in one transaction through the multi-row `commitWork` of Task 12, conditional on the old state. Only after that does it confirm the new uid
- [x] the callback check follows the chain (`PAY#.chainId`): the payment's `orderId` must be a booking whose row has the same `chainId`
- [x] as built:
  - the lock holder reads the new booking before the move, so the new row has its `start`, deadline and cutoff (`computeTerms`) from the beginning
  - under the lock, `bookings.findLive` follows `movedTo`: a webhook, a callback or a pay visit that waited, or that has an old uid, works on the live row
  - `claimBooking` has the walk for the webhook, the scan and `restore`. A kept payment that cannot be used writes `movedTo` on the `cancelled_kept` row and the new chain's row in one transaction
  - when the new uid already has a chain of its own (the walk stopped), the money of the old chain goes back, whatever the refund rule says: the booker pays for the new one
- [x] tests:
  - [x] row 10, booker reschedule of a `confirmed` booking. With `BOOKING_REQUESTED` on the new uid (the only webhook Cal.com sends), and with it lost and the old row read by the check, the new uid is confirmed with no new payment, no mail and no refund, and the payment stays `SUCCEEDED`. Bug caught: a booker charged twice, or refunded and still booked
  - [x] row 8 then 10: the booker reschedules between our confirm and its read-back; the payment moves to the new uid, with no refund and no second payment. Bug caught: a booker refunded and asked to pay again
  - [x] row 10 race: the old uid's refund path and the new uid's move run at the same time. The result has one owner: moved and not refunded. Bug caught: the new booking confirmed while its money is refunded
  - [x] row 10 state carry: a `confirmed` booking moved, then the new booking cancelled by the booker after the cutoff, before our sweep confirmed it, and also between our confirm and its read-back. The result is `cancelled_kept`, not a refund. Bug caught: a full refund that the rule forbids
  - [x] row 10 from `paid`, and a host reschedule (new booking `accepted`, only `BOOKING_RESCHEDULED` on the new uid, or found by the check): the new row ends `confirmed`, and a later cancel inside the refund window refunds it. Bug caught: a moved booking with no row, so no refund
  - [x] two moves before the sweep (A → B → C, with B's move not yet done): C finds A by the walk, one chain, no new payment. Bug caught: a second chain and a second charge
  - [x] row 4: a pending unpaid booking rescheduled keeps the first `deadlineAt`, its payment and its link: no second mail, a payment through the first mail confirms the new uid, and without one it is declined at that deadline. Moved to a `start` before the deadline, it is due at `start`. Bugs caught: a slot held with no payment by rescheduling every 119 minutes; a dead link in the booker's inbox
  - [x] row 4 with a paid race: the payment is already `SUCCEEDED` when the move is read. Row 3 applies first, then row 10. Bug caught: a booker who paid asked to pay again
  - [x] row 13 after a move: a booker who reschedules from one hour before `start` to next month, then cancels, gets no refund under a 24 h rule. Bug caught: the refund rule escaped by a reschedule
  - [x] row 13 after a move earlier: a booking 30 days out moved to tomorrow, then cancelled 1 h before the new `start`, gets no refund under a 24 h rule. Bug caught: the old, far cutoff used for a near booking
  - [x] walk: a booking rescheduled from one made before MONEI was on (no row in the walk) follows row 1; a walk longer than 10 steps stops and follows row 1 with a warning log. Bug caught: an error page or an endless loop for a normal reschedule
  - [x] scan + reschedule: a paid booking rescheduled by the booker, both webhooks lost; the scan finds the new pending uid and the walk moves the existing chain to it, with no new payment. Bug caught: a second charge for a rescheduled booking
  - [x] row 10 from `cancelled_kept`: after a host "Request reschedule" outside the refund window, the booker's new booking is confirmed with the first payment, with no new payment and no mail. Inside the window the first payment is refunded once, and the new booking starts a new chain with its own link. After a key change to another account it starts a new chain with `critical`, and no MONEI read of the old payment. Bugs caught: a booker charged twice for a move the host asked for; a free booking on a refunded payment
  - [x] row 10 from `cancelled_kept` after the merchant refunded by hand in the dashboard: the new booking starts a new chain with its own payment and link. Bug caught: a free confirmed booking
  - [x] a second rebook from one old booking (its row is `moved` to another uid) starts a new chain. Bug caught: a slot held with no row
  - [x] a row moved as `confirmed` whose confirm keeps failing with 5xx is retried by the back-off, and logs `critical` once after 1 hour. Bug caught: a paid booking left unconfirmed with nobody told
  - [x] a new booking from a `closed_unpaid` chain starts a new chain. Bug caught: a rebooking that never gets a link
  - [x] row 16: a `confirmed_unpaid` booking rescheduled is never declined, and a late `SUCCEEDED` of its payment ends `confirmed` on the new uid with no refund. Bug caught: a booking the host accepted cancelled by us
  - [x] row 10a: a paid booking rescheduled to one of another event type is refunded in time and kept after the cutoff, and the new booking gets its own payment, at its own price. The same for an unpaid one, whose late money goes back, and for a rebook after a kept payment. A new booking of a type without payments or with another host is left alone. Bug caught: a booking confirmed with a payment that does not cover it, or one that is not ours declined
  - [x] a late `SUCCEEDED` after two moves reaches the live row and is not refunded. Bug caught: a paid, moved booking refunded
- [x] run the tests

### Task 14: Routes: return pages, Cal.com webhook, MONEI callback

**Files:**
- Create: `service/src/handlers/pay.ts`, `service/src/handlers/calcomWebhook.ts`, `service/src/handlers/moneiCallback.ts`, `service/src/calcom/signature.ts`, `service/src/pay/messages.ts`, `service/src/pay/page.ts`
- Modify: `service/src/entries/router.ts`, `service/src/log.ts`, `service/src/http/page.ts` (`referrerPolicy`), `service/src/db/bookings.ts` (`bookingUidSchema`), `service/test/integration/lambda-entry.test.ts`
- Create: `service/test/unit/calcom/signature.test.ts`, `service/test/integration/routes.test.ts`

- [x] `GET /api/pay/:connectionId/return?uid=` → `onReturn`. The uid may be an old one of the chain (`onReturn` and `onRetry` follow `movedTo` themselves). It reads the payment:
  - the page follows Technical Details › MONEI payment; the booking URL is `CALCOM_APP_URL/booking/{uid}`
  - the "Try again" form posts to `/retry` → `onRetry`
  
  Messages in es, ca, en, fr, pt, by `pickPageLanguage` of `language.ts`. Logs keep the route pattern only (the query string carries attendee data).
- [x] `log.ts`: add `/api/webhooks/calcom/:connectionId`, `/api/pay/:connectionId/return` and `/api/pay/:connectionId/retry` to `moneyRoutes`, so that an unhandled error there logs `critical` (a mark refused by `purgingAt` is one)
- [x] `POST /api/webhooks/calcom/:connectionId`:
  1. check `X-Cal-Signature-256` on the raw body (the API Gateway base64 body, decoded byte for byte) with the connection's secret, constant time, length first
  2. read `triggerEvent` and `payload.uid` only; ignore a uid whose row belongs to another connection
  3. call `onBookingChanged` (it finds out itself whether the uid has a row), with `isCancel` for `BOOKING_CANCELLED` and `BOOKING_REJECTED`, then answer 200. A failed Cal.com read of a uid with no row, a 404 too, answers 503, 502 or 409 (as `failUpstream` maps it) with a `warning`, so that Cal.com sends the webhook again; every other error answers 500 with `critical`
  
  An unknown connection gets 404, a wrong signature 401. A disconnected connection is served: it can still owe a refund. A signed body with another trigger or a malformed uid gets 200 and a `warning`.

  The handler has 15 s, so an expired access token is refreshed only in its first 6 seconds (Technical Details › Locks). Later the call is `retryable`: the mark stays, the answer is 200, and the sweep does the work.
- [x] `POST /api/callbacks/monei/:connectionId` → `onMoneiResult(connectionId, paymentId, deadline)`: 204 for `unknown_connection`, 401 for `unknown_payment`, 200 for `accepted` (also when the lock was held), or 500 on an error
- [x] test, signature: a missing header, an empty stored secret with a header made with an empty key, a wrong secret, a re-serialized body, a case-changed digest, an added `sha256=` prefix, and a short, long or multibyte header all return false without throwing. The correct one passes. Bug caught: forged webhooks that cancel or refund bookings
- [x] test, routes:
  - a base64 webhook body verifies (as Holded `lambda-entry.test.ts:129`)
  - a webhook to connection A signed with connection B's secret is refused
  - a signed webhook to A naming B's uid changes no row
  - `BOOKING_REQUESTED` writes the row and sends the link (assert the row and the nock calls); `BOOKING_RESCHEDULED` on an unknown uid runs the walk
  - the callback answers 200 when the lock is held
  - `/return` with an old uid of a moved chain shows the page of the live row
  - `/retry` from another origin is refused
  
  Bugs caught: every prod signature failing; a secret loaded by the wrong id; cross-merchant cancels; a broken return page; CSRF retries
- [x] run the tests

As built:
- Each id, uid and payment id is checked for its format before the first read. DynamoDB refuses a very long key, so without the check a stranger could raise the alarm.
- `/return` redirects (303) to the Cal.com booking, or shows a page. `/retry` also redirects to the new payment: with a page as its answer, each reload would make one more payment. The processing and the "try again later" page link to `/return`, not to `/retry`.
- The page with the "Try again" form has `referrer-policy: same-origin`. With `no-referrer`, the default of our pages, browsers send the form with `Origin: null` and the origin check refuses every booker (seen in Chromium, Firefox and WebKit).
- An error of ours during a visit is caught in `handlers/pay.ts`: `critical`, and the booker gets the "try again later" page with a 503.
- The language is the browser's (`Accept-Language`), else Spanish: no row has the booker's language, and a page needs no Cal.com read.
- No text says that a payment failed.

### Task 15: Settings API, disconnect and UI

**Files:**
- Create: `service/src/handlers/settings.ts`, `service/ui/*` (shell from Holded: `api.ts`, `amount.ts`, `hooks.ts`, `parts.tsx`, `EventTypes.tsx`, `Bookings.tsx`, `Connection.tsx`, `style.css`)
- Modify: `service/src/handlers/connection.ts`, `service/src/handlers/session.ts`, `service/src/entries/router.ts`, `service/src/db/eventTypes.ts`, `service/src/db/bookings.ts` and `service/src/db/payments.ts` (the lists), `service/src/eventTypes/eventTypes.ts` (its reason texts), `service/ui/main.tsx`, `service/src/db/connections.ts` (`disconnectedAt`)
- Create: `service/test/integration/settings.test.ts`, `service/test/unit/amount.test.ts`

- [x] routes behind the session and Holded's `writeGuard`: `GET /api/event-types`, `PUT`/`DELETE /api/event-types/:id`, `GET /api/bookings`
- [x] the lists of `ET#`, `BK#` and `PAY#` rows are a consistent Query on the connection's partition by `rowPrefixes`, all pages, never the `due` or `check` index: they lag, and a `stopped` or ended row is in neither
- [x] `DELETE /api/session` behind `writeGuard`, without a session check, signs out with `sessions.buildSignOutCookie()`, and the UI has a "Sign out" button. Test: the reply clears the session cookie, and a cross-origin call is refused. Bug caught: a merchant on a shared computer who cannot end the 12-hour session
- [x] `DELETE /api/connection`:
  - sets `disconnectedAt` first and keeps `CALUSER#`, the tokens and the key: from then on no setup can start, and the sweep restores what this run does not reach
  - then calls `disable` on every `ET#`, one after the other; a failure leaves that type `restoring` and does not stop the others. A type that answers "busy" is restored by the sweep, which also restores a type whose `enable` ran at the same time
  - The sweep goes on as Technical Details › Sweep.
  - In `needs_reconnect` the restore cannot run: the types stay `restoring`, and the UI tells the merchant to turn off confirmation by hand.
- [x] UI:
  - the connection status, with the `needs_reconnect` banner
  - Connect with MONEI (choose Live or Test, `POST /api/connect/start` with `{mode}`, then navigate to the `url` of the answer) or a pasted key
  - the event type list: settings, greyed types with the reason, `broken`, `restoring` and `stopped` badges with the reason, "add a MONEI key first" when none is set
  - recent bookings with their state (`confirmed_unpaid`, `refund_failed` and "link not sent" with its reason highlighted), and a link to the payment page of an unpaid booking, so that the host can send it again
  - in test mode, a note: links go only to the MONEI account admin's address
  - disconnect
- [x] test: every route but the sign-out refuses no session, and another connection's session reaches only its own rows; a cross-origin `PUT`/`DELETE` is refused by `writeGuard`. Bug caught: one merchant changing another's types; CSRF
- [x] test: disconnect restores every enabled type and deletes only our webhooks. With one type deleted in Cal.com, the others are still restored; that one is listed as not back yet, and the sweep ends it after an hour. Bug caught: types left requiring confirmation after the merchant leaves
- [x] test: a `SUCCEEDED` callback for a disconnected connection inside retention, on a `pending` booking, ends `confirmed` with the kept key (as Holded `callback.test.ts:129`). Bug caught: money taken after disconnect and never confirmed or returned
- [x] run the tests

As built:
- `GET /api/event-types` answers `{calcom, eventTypes}`. When Cal.com fails (`unavailable`) or the access has ended (`needs_reconnect`), it still lists the types that have an `ET#`.
- `PUT /api/event-types/:id` always calls `eventTypeSetup.enable`, which chooses between a setup and a change of the settings.
- `GET /api/bookings` has the newest 100 bookings, and each older one that waits for its payment or has a failed refund, without `moved` rows. `refund_failed` comes from the `PAY#` rows of the chain. `payUrl` is the MONEI page of the payment, only while the booking can be paid.
- `DELETE /api/connection` answers `{unfinished, needsReconnect}`: the session ends with it, so the page must say now which types the merchant must change by hand. It creates no payment, so `moneyRoutes` did not change.
- When the answer of a disconnect gets lost, the page reads `GET /api/connection`: a 401 means that it was done.
- A new sign-in after a disconnect connects the merchant again. It gives us back the access that an open restore needs, but a type that the disconnect did not reach stays on. So the page tells the merchant to turn each type off and to disconnect once more.
- A price such as "1,234" is refused, as it can be a thousand or three decimals.

### Task 16: Connect with MONEI

**Preconditions:** the monei-node-sdk release of Task 5.

**Files:**
- Create: `service/src/connect/*` (from Holded, trimmed), `service/test/integration/connect.test.ts` (adapted from Holded's)
- Modify: `service/serverless.yml` (`MONEI_CONNECT_URL`), `buildspec.yml` and `service/src/env.ts` (`MONEI_CONNECT_URL`, from the SSM parameter `connect-url`; Task 7 left both out), `service/src/entries/*`, `service/package.json`, `pnpm-lock.yaml`

- [x] bump `@monei-js/node-sdk` in `service/package.json` and the lockfile; copy Holded's `connect/` (`start.ts`, `callback.ts`, `service.ts`, `page.ts`, `messages.ts`) without `checkHoldedKey` and `connection/create.ts`. Do not copy the nonce cookie: `http/nonceCookie.ts` has it (`createNonce("monei", state)`, `readNonceHash`, `buildNonceClearCookie`)
- [x] Connect starts only from a session, with a `monei`-kind state that holds `connectionId`. The callback calls `attachMoneiKey(ctx, {connectionId, moneiKey, mode}, deadline)` with the scoped key (name "Cal.com", client `calcom`, callback from Holded's `buildRedirectUri(ctx.env)`, so dev uses `calcom.monei-dev.com`) and the mode
- [x] test: Connect with no session is refused. A callback attaches the key to the session's connection and to no other. Two concurrent callbacks exchange the code once (Holded `connect.test.ts:182`). Bugs caught: a key on another merchant's connection; a double exchange
- [x] test: a refused key (another account while a row is open), a refused mode, a lost answer and a failed save each tell the merchant which key to revoke. Bug caught: unused keys that nobody revokes, until the MONEI account reaches its limit and Connect stops working
- [x] run the tests

As built:
- `POST /api/connect/start` takes `{mode: "live" | "test"}`, behind the session and `writeGuard`, and answers `{url}`. The browser navigates to it.
- `GET /api/connect/callback` always ends on a page with a link to `/`. The state names the connection; the session cookie is `SameSite=Strict` and does not come along. The callback sets no session cookie.
- `attachMoneiKey` alone decides if the key is stored. The page names a key as the dashboard lists it (`mk_test_…1234`), because several connections can have a "Cal.com" key of one MONEI account.
- After a failed save the key can be stored all the same, so the page asks to revoke it only after a new Connect.
- The routes run on the `http` function. The code exchange has at most 20 s of the 25 s request budget, the function has 29 s, and HTTP API ends a request at 30 s.
- `MONEI_CONNECT_URL` defaults to `https://oauth.monei.com`. Only a stage named `dev` needs the SSM parameter `connect-url`: its default is a placeholder that fails.

### Task 17: Rewrite the docs page for the connector
**Repo:** private. Change the Cal.com page in English and Spanish, and the bookings overview if it describes the app.

- [x] replace the in-app steps:
  - open `calcom.monei.com` and sign in with Cal.com
  - Connect with MONEI or paste a key
  - turn on MONEI per event type (price, methods, refund rule)
- [x] state the limits:
  - personal event types only
  - the booker pays from a link sent by email, within 2 hours; then the booking is declined
  - the mail limits; in test mode the link reaches only the MONEI account admin
  - Cal.com's "request" email
  - to accept a booking without an online payment, confirm it in Cal.com before the deadline
  - a reschedule keeps the payment and the first refund cutoff, when the new booking is of the same event type. Else the first booking counts as cancelled, and the new one needs its own payment
  - late payments are refunded
  - disconnect restores the event types
  - a cancel by the host follows the same refund rule; to refund in full, use the MONEI dashboard
  - after a reschedule, the refund cutoff is the EARLIER of the old and the new one
  - the time to pay ends at the start of the booking, when that is earlier than 2 hours
  - 7 currencies (EUR, USD, GBP, CHF, SEK, DKK, PLN), and Bizum in EUR only
  - the booking form must ask for the booker's email address
  - do not revoke the MONEI API key after a disconnect while paid bookings are open: refunds need it
  - each Connect makes a new "Cal.com" key; revoke the old one
  - after a disconnect and a new sign-in, turn off each event type that still shows as on
  - "Try again" is possible until 10 payments were made for a booking
- [x] keep "Coming soon" until the listing is live
- [x] the docs checks and the Spanish sync check pass; curl every docs link of the page

The page is written (2026-12-22); it is published with the launch.

### Task 18: E2E on the dev stack

**Preconditions:**
- The dev stack is deployed with a lowered `DEADLINE_MINUTES`, the Connect client is registered on dev, and Task 16 is done.
- The merchant is the OAuth client's owner account. While the client is pending, only that account can sign in. The sign-in and Connect with MONEI are steps by hand in a browser. The specs use that browser through `E2E_MERCHANT_COMMAND` (README), and save no session.
- The booker books with the `adminEmail` of the MONEI test account: in test mode MONEI mails nobody else.
- The Cal.com API key is in env. The specs need no MONEI key: they read the payment status as the payment page does.

**Files:**
- Create: `e2e/specs/*.spec.ts`, `e2e/specs/support/*.ts`, `e2e/scripts/*.ts` (helpers for test accounts: slots, bookings, cleanup)
- Modify: `README.md` (how to run the E2E and refresh the sign-in)

- [x] against `calcom.monei-dev.com`:
  - sign in and Connect with MONEI (test mode): the key is attached, and the dashboard's scoped-key list shows "Cal.com"
  - enable a type: the description shows the price. One hour later (a drift check) it still has one price line, also after an edit of the description in the Cal.com UI
  - a type with an analytics app can be enabled, and keeps the settings of that app
  - book: the link mail arrives (the row has `linkSentAt`); open `secure.monei.com/payments/{paymentId}` (the id from `GET /api/bookings`) and pay with a test card: the booking is confirmed
  - book, fail the payment, "Try again", pay: confirmed, with one paid payment
  - book and leave: declined after the deadline, and the slot is free (Cal.com slots API)
  - pay, then the booker cancels inside the rule: refunded
  - pay, then the booker cancels outside the rule: `cancelled_kept`, no refund (this checks the real cancel-time field)
  - pay, then the host cancels: refunded (inside the rule)
  - pay, then the host asks for a reschedule outside the rule and the booker picks a new time: confirmed, no second payment
  - pay, then the booker reschedules: the new booking is confirmed, the payment is still `SUCCEEDED`, and there is no second payment
  - pay, then the host reschedules: the new booking is confirmed, and a cancel of it inside the rule refunds (this checks the real host-reschedule webhook)
  - disable and disconnect: the type's original settings are back
  - the settings page: connect, turn on, change to "No refund" and to 0 hours, turn off, disconnect; the state text of each booking and event type of these scenarios shows
- [x] the other states of the lists, not run on the real services because a normal flow does not reach them. The tests check the state that the page gets, not its words:
  - a link that was not sent, a refund that is not done yet, a refund that failed, an event type that needs attention: covered by `service/test/integration/settings.test.ts`
  - a booking confirmed before it was paid: covered by `service/test/integration/booking-payments.test.ts`
- [x] a type with an enabled payment app cannot be enabled, and one whose payment app was switched off can: not run on the real services, because it needs an account with another payment provider; covered by `service/test/integration/event-types.test.ts`
- [x] check on the real services, and write each answer here:
  - one signed Cal.com webhook and one MONEI callback pass through the deployed routes (the byte-exact body and the signature): yes. The link goes out seconds after the booking, and a payment is confirmed when the booker does not come back from the payment page
  - which booking `rescheduledToUid` names after a second new booking from one old one: the latest new booking
  - the redelivery of a webhook after a 502 and after a 409: after a 502 it comes 3 more times within a minute, after a 409 it does not come again
  - whether `GET /v2/event-types` returns every type of an account with more than 100 (the public API reference describes no paging): yes, all 114 in one answer
  - `bookingFieldsResponses.email` is the booker, on a booking with guests: yes
  - the "Open payment page" address of the bookings list opens the payment: yes
- [x] a forced `critical` log on each function reaches the alarm topic: yes. The metric counted a line of `http` and a line of `sweep`, the alarm sent one alert, and it went back to OK by itself about 7 minutes after the last line. While it is on, a further critical line sends no second alert
- [x] each spec cleans up after itself, also when it fails (cancel bookings, turn payments off, delete its type; after the disconnect of the disconnect spec, payments are off already)
- [x] runs headless; run the E2E
**Gate before the production release (not before the end of this task):** one reschedule check by hand, details kept internally. It can change row 7. The checks on the real services above are done too, and the deploy build ran the whole test suite (`scripts/test-without-docker.sh`).

### Task 19: Verify acceptance criteria

The tests are in `service/test/integration/`. For each rule, a change that breaks it made the named tests fail.

- [x] a booking of a paid personal event type gets the payment link by email and is confirmed only after `SUCCEEDED`, on a free Cal.com account
  - Evidence: `routes.test.ts` "makes the booking of BOOKING_REQUESTED and sends its link", `booking-payments.test.ts` "confirms the booking when the payment succeeds, with a next read before the start", "leaves a … booking open while its payment is being processed"; "book" in Task 18, and the answers of the spike on the free plan
- [x] an unpaid booking is declined after the deadline and the slot is free again
  - Evidence: `booking-payments.test.ts` "declines an unpaid booking at the deadline"; "book and leave" in Task 18
- [x] cancel, reject and reschedule follow the rules, with no double refund or double charge
  - Evidence: `booking-payments.test.ts` "decides about the money of a cancel …", "refunds a booking that the host rejected, once for two webhooks", "does not refund again when the answer to the first refund got lost"; `reschedule.test.ts` "confirms the new booking with the same payment, found by …"; `sweep.test.ts` "two workers on one chain"; the cancels and reschedules in Task 18. A rejection by the host is covered by the tests only
- [x] disable and disconnect restore every event type and keep the merchant's description edits
  - Evidence: `event-types.test.ts` "gives back the policy and keeps the merchant's later text, with no price line", "restores the first policy when the merchant tried twice to turn payments on", "keeps the text that the merchant writes while …"; `settings.test.ts` "puts back every type that it can, deletes only our webhooks and leaves the rest to the sweep"; "disable and disconnect" in Task 18
- [x] run `pnpm lint`, `pnpm typecheck`, `pnpm test`: no finding, and 671 of 671 tests pass
- [x] run the E2E (**Preconditions:** as Task 18): all specs passed on the dev stack on 23 December 2026, with the connector at `b8e76b2`. The spec of a reschedule by the booker passed after a fix: it waited 90 seconds for the move, and a move that meets a held lock is left to the next sweep, up to 5 minutes later
  - Known and accepted: a description that the merchant saves in Cal.com in the same second as "Turn off" can be lost, or can keep its price line

### Task 20: Update documentation
- [x] the docs page has every rule listed in Task 17
- [x] `README.md`: what the connector does, merchant setup, self-host notes (Connect with MONEI only on `calcom.monei.com`; elsewhere a pasted key), the known limits
- [x] `CLAUDE.md` and `CONTEXT.md` still match the code (both exist since Task 11)
- [x] `CHANGELOG.md` entry for 1.0.0

### Task 21: Optional redirect after booking

**Preconditions:** a Cal.com account on a paid team plan, and these answers on it (a team trial still gave 403 on 2026-12-22):
- Does PATCH `successRedirectUrl` work on a **personal** type?
- Does a `pending` booking redirect, with `uid` in the query?
- What does the type do after a downgrade to free?

**Files:**
- Modify: `service/src/calcom/client.ts` (`patchEventType` takes only the policy and the description), `service/src/calcom/schemas.ts` (`successRedirectUrl`, `forwardParamsSuccessRedirect`), `service/src/db/eventTypes.ts` (`redirect`, and the URL in `original`), `service/src/eventTypes/eventTypes.ts`, `service/src/bookings/bookingPayments.ts`, `service/src/handlers/pay.ts`, `service/src/entries/router.ts`, `service/test/integration/event-types.test.ts`, `service/test/integration/routes.test.ts`, the docs page

- [ ] `enable`, after `ok`: when `forwardParamsSuccessRedirect` is true, PATCH `successRedirectUrl` = `/api/pay/{connectionId}` **alone**. A 403 means the plan has no redirect: store `redirect: "unavailable"` and stay `ok`; on success store `redirect: "on"`. Save the original URL in `original` and `redirect: "installing"` first
- [ ] `restore` puts the original URL back (`null` when there was none), only when `redirect` is `on` or `installing` and the type's URL reads as ours, in its own PATCH after the core restore. A 403 there does not keep the type `restoring`: it ends with a note in the UI to clear the redirect by hand. On a type enabled before this task, the drift check first saves the current URL in `original` and `redirect: "installing"` in one write, as `enable` does. The drift check re-applies ours, and never marks a type `broken` because of the redirect
- [ ] `GET /api/pay/:connectionId?uid=` → `onPayVisit`: row 1 when there is no row yet, then the current payment's URL. It creates the payment as row 23 when there is none, and the mail is still sent. `paid`, `confirmed`, closed, expired and paused as `/return`
- [ ] test: the redirect PATCH lands but its answer is lost, from `enable` and from the drift check, then disable puts the original URL back. Bug caught: bookers sent to a dead page
- [ ] test: disable on a plan without the redirect ends restored, with no redirect PATCH. Bug caught: a type that stays `restoring` for ever
- [ ] test: a 403 on the redirect PATCH leaves the type `ok` with confirmation, price line and webhook. Bug caught: MONEI cannot be turned on with a free Cal.com account
- [ ] test: the visit before, during and after the webhook gives one row, one payment and one mail; a visit with another connection's uid creates nothing. Bugs caught: two charges; a crafted URL that bills for the wrong merchant
- [ ] test: enable then disable gives back the merchant's own redirect, or none, also on a type enabled before this task. Bug caught: bookers sent to our pay page after the merchant left
- [ ] run the tests

## Post-Completion
*External actions, no checkboxes.*

**Release and deploy order:**
1. The MONEI services (Tasks 1-4 and 6) and the monei-node-sdk release (Task 5): dev first, then prod.
2. MONEI-Calcom dev, then prod.

**AWS setup** (dev and prod):
- a CodeBuild project per stage, and the alarm topic. The build needs no privileged mode: it runs DynamoDB Local as a Java process
- the domains `calcom.monei-dev.com` and `calcom.monei.com`, with the ACM certificate in us-east-1
- the SSM parameters under `/calcom-monei/<stage>/`. `buildspec.yml` reads the String ones, and a missing one stops the deploy:
  - String: `domain`, `certificate-arn`, `public-base-url` (an origin with no path), `alarm-topic-arn`, `calcom-client-id`
  - String, dev only: `deadline-minutes` = `15`, `connect-url` = `https://oauth.monei.com`
  - SecureString, read by the app at run time: `encryption-key`, `calcom-client-secret`

**Cal.com OAuth review:**
- The client "MONEI" is created on a MONEI-owned account, with the final scopes and the prod redirect URI, once dev works.
- A pending client works only for its owner, so **the prod launch waits for the approval.**

**Manual check in dev:** a forced `critical` log reaches the alarm; Bizum end to end, if the test account offers it.

**Launch (after the OAuth approval and the reschedule check by hand, Task 18):**
- prod deploy, then remove "Coming soon" from the docs page
- send Cal.com the listing data in one mail:
  - name "MONEI", publisher MONEI Digital Payments SL, the public support address
  - category Payment, the docs page link
  - the short and long descriptions (what it reads and writes: event types, bookings, event-type webhooks)
  - the 512x512 logo, screenshots, a contact
- the launch is complete when every deploy unit is in prod
