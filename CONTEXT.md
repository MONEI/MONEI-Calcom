# Context

The words of this repo. Use them in code, tests, comments and docs. A word under _Avoid_ is wrong only with the meaning of that entry.

**Merchant**
The person who signs in with Cal.com and takes the payments.
_Avoid_: customer, host (that is the Cal.com role in a booking)

**Booker**
The person who books, gets the link and pays.
_Avoid_: customer, attendee (that is the Cal.com field), guest (that is another person whom the booker adds), client

**Connection**
One Cal.com user who signed in, with their tokens and their MONEI key. It stays after a disconnect, because it can still owe refunds.
_Avoid_: account, installation, integration

**Connect with MONEI**
The merchant approves access in MONEI, and MONEI makes a new API key for the connection. It is the alternative to a pasted key. Short form: Connect.
_Avoid_: reconnect (that is a new Cal.com sign-in), sign-in, OAuth

**Event type**
A Cal.com event type that takes MONEI payments, with its price and its refund rule. It is on (`ok` or `broken`), in setup (`enabling`), in a restore (`restoring`) or `stopped`.
_Avoid_: service, product, meeting type

**Chain**
A booking and all the bookings that it was rescheduled to. It has one current payment, one deadline and one refund cutoff. Its id is the uid of the first booking.
_Avoid_: thread, series, group

**Current payment**
The payment that counts for a chain. "Try again" replaces one that ended with a new payment, so a chain can have several, at most 10. A replaced payment keeps a last read.
_Avoid_: active payment, latest payment, attempt

**Deadline**
The time until which the booker can pay (`deadlineAt`): 2 hours after our first sight of the booking, or its start when that is earlier. A move never makes it later.
_Avoid_: expiry, timeout, time budget (that is for our own calls)

**Time budget**
The time that one request or one sweep has for its calls. In the code it is the class `Deadline`, passed as `deadline`.
_Avoid_: deadline (that is the booker's), lease (that is for a lock)

**Refund rule**
What the merchant chose for a cancelled booking: no refund, or a refund until some hours before the start.
_Avoid_: policy (that is the confirmation policy of Cal.com), terms

**Refund cutoff**
The last moment of a cancel that the refund rule pays back (`refundCutoffAt`). After a move it is the earlier of the old and the new one.
_Avoid_: deadline, limit

**Unseen cancel**
A cancel webhook that the read after it did not show (`unseenCancelAt`). Its arrival counts for one more hour, and only when a read then shows the cancel.
_Avoid_: false cancel, pending cancel

**Kept payment**
The payment of a booking that was cancelled after its refund cutoff, or with no refund. The merchant keeps it, and it can still pay for the booking that comes after it, when that one is of the same event type and host.
_Avoid_: forfeited payment, credit

**Missing**
A booking, a payment or an event type that we know, and that Cal.com or MONEI answered a 404 for (`missing`). It can come back at the next read, so this decides nothing.
_Avoid_: deleted, not found, lost (that is a webhook or a walk)

**Gone**
Missing for an hour, with no read that found it. Only then do we act on it.
_Avoid_: deleted, expired, cancelled (that is a status)

**Owed confirm**
The booking is paid, and no read showed it as accepted yet. A paid row has it, and a confirmed row after a move (`isConfirmOwed`).
_Avoid_: unconfirmed (that is the Cal.com filter), pending

**Move**
A chain goes on at the new booking after a reschedule, with its payment, its sent link and its terms. The row of the old booking ends as `moved`. Only to a booking of the same event type and host: a payment covers no other one. Else the old booking ends like a cancelled one.
_Avoid_: transfer, migration, copy

**Walk**
The look back from a rescheduled booking to the nearest earlier one that has a row, to find its chain. It is lost when one of the bookings in between is gone or Cal.com refuses to show it, or when there are more than 10.
_Avoid_: search, history, trace

**Claim**
Giving a booking of ours that has no row yet its work: a row of its own, or the row of the earlier booking that it was rescheduled from. The webhook, the scan and the restore of an event type claim.
_Avoid_: import, adoption, registration

**Link**
The MONEI payment page address that the booker gets by email. A chain has one link mail.
_Avoid_: invoice, checkout, payment request

**Mark**
A write without a lock that makes a row due now, because a webhook or a callback said that something changed. It never decides anything.
_Avoid_: flag, event, notification

**Due**
The row has urgent work at a time. The sweep reads these rows first.
_Avoid_: queue, job, pending (that is a booking status)

**Check**
The row is only read again at a time, to find a change that no webhook told us.
_Avoid_: poll, sync, refresh (that is for tokens)

**Last read**
The one check of a payment an hour after it ended unpaid or was replaced, to find money that came in all the same.
_Avoid_: final check, reconciliation

**Failed try**
A run that could not advance a row. The row counts them (`attempts`) and waits longer after each one.
_Avoid_: attempt (for a payment), error

**Stuck row**
A row that did not advance for an hour. It raises the alarm once.
_Avoid_: dead, blocked (that is a held lock), stalled (that is a connection)

**Stalled connection**
A connection that cannot do its work: Cal.com needs a new sign-in, or no scan was complete for hours. It raises the alarm once a day.
_Avoid_: broken (that is an event type), stuck

**Pay visit**
The booker opens our page: they come back from the MONEI page, or ask for a new payment.
_Avoid_: session, callback (that is from MONEI)

**Open row**
A booking or payment row that is due or has a check, or an event type in setup or in a restore. While a connection has one, its MONEI key cannot change to another account and the connection is not purged.
_Avoid_: active row, pending row

**Price line**
Our one line in the description of an event type: the price, and how the booker pays.
_Avoid_: marker, banner, footer

**Drift**
A difference between an event type in Cal.com and what we set: the confirmation policy, the price line or our webhook. The sweep puts our values back.
_Avoid_: conflict, mismatch

**Restore**
Puts an event type back as the merchant had it, without our fields.
_Avoid_: reset, rollback, uninstall

**Sweep**
The scheduled run that finishes open work, looks for drift and repeats what failed.
_Avoid_: cron, job

**Scan**
The sweep's look for bookings that wait for confirmation and have no row, because their webhook got lost.
_Avoid_: import, sync

**Purge**
Deletes a disconnected connection and its rows after the retention time, when it has no open row and no event type is on.
_Avoid_: cleanup, expiry
