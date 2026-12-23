import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import type { Claims } from "../bookings/claims.ts";
import { type CalcomClient, WEBHOOK_TRIGGERS } from "../calcom/client.ts";
import { CalcomError, isCalcomNotFound, isCalcomRefusal } from "../calcom/errors.ts";
import type { CalcomConfirmationPolicy, CalcomEventType } from "../calcom/schemas.ts";
import type { createCalcomAccess } from "../calcom/tokens.ts";
import { runOnConnection } from "../connection/lockedRun.ts";
import type { createSecrets } from "../crypto/secrets.ts";
import type { Connection, Connections } from "../db/connections.ts";
import { buildFailedTry, computeRetryTime, noTries } from "../db/due.ts";
import type { createEventTypes, EventTypeFields, EventTypeReason, EventTypeRow } from "../db/eventTypes.ts";
import type { createLocks } from "../db/locks.ts";
import type { Deadline } from "../deadline.ts";
import type { Env } from "../env.ts";
import { log } from "../log.ts";
import { readKnown } from "../missing.ts";
import { disconnectedRefusal, type Refusal } from "../refusal.ts";
import { currencies, MAX_REFUND_HOURS, paymentMethods } from "./options.ts";
import { buildPriceLine, putPriceLine, removePriceLine } from "./priceLine.ts";

// The largest that MONEI's API takes, in hundredths.
const MAX_AMOUNT = 10_000_000;

const refundHoursText = `Enter whole hours from 0 to ${MAX_REFUND_HOURS} for the refund.`;

const settingsSchema = z
  .strictObject({
    amount: z.int("Enter a price.").min(1, "Enter a price above 0.").max(MAX_AMOUNT, "This price is too high."),
    currency: z.enum(currencies, `Choose one of these currencies: ${currencies.join(", ")}.`),
    paymentMethods: z
      .array(z.enum(paymentMethods, "Choose card, Bizum, Apple Pay or Google Pay."))
      .min(1, "Choose at least one payment method."),
    /** Null: a cancel is never refunded. */
    refundHoursBefore: z
      .int(refundHoursText)
      .min(0, refundHoursText)
      .max(MAX_REFUND_HOURS, refundHoursText)
      .nullable(),
  })
  .refine((settings) => settings.currency === "EUR" || !settings.paymentMethods.includes("bizum"), {
    message: "Bizum takes payments in EUR only.",
  })
  // The row has no null: an absent refund cannot be read as 0 hours.
  .transform(({ refundHoursBefore, ...settings }) => ({
    ...settings,
    refundHoursBefore: refundHoursBefore ?? undefined,
  }));

// A pending booking holds its slot, and only our confirm accepts it: a host's calendar answer would
// accept a booking that nobody paid.
const ourPolicy = {
  type: "always",
  blockUnconfirmedBookingsInBooker: true,
  allowHostCalendarConfirmation: false,
} as const satisfies CalcomConfirmationPolicy;

/** For the merchant. */
export const reasonTexts: Record<EventTypeReason, string> = {
  seats: "MONEI payments do not work with event types that have seats.",
  recurring: "MONEI payments do not work with recurring event types.",
  other_owner: "MONEI payments work only with your own personal event types.",
  other_app: "This event type has a price or a payment app in Cal.com. Remove them first.",
  no_email: "This event type must ask for an email address: the payment link goes there.",
  deleted: "This event type does not exist in Cal.com any more.",
  refused: "The MONEI settings for this event type are not complete in Cal.com.",
};

type Target = { connectionId: string; eventTypeId: number };

const lockRefusals = {
  held: { status: 409, error: "This event type is being changed. Try again." },
  gone: disconnectedRefusal,
} satisfies Record<string, Refusal>;

type EventTypeSettings = z.output<typeof settingsSchema>;

/**
 * One locked run on one event type. `connection` was read under the lock. `row` is always the stored
 * one: `save` replaces it.
 */
type Run = { connection: Connection; eventTypeId: number; calcom: CalcomClient; row?: EventTypeRow };
type RowRun = Run & { row: EventTypeRow };

function hasRow(run: Run): run is RowRun {
  return run.row !== undefined;
}

function findIneligibility(eventType: CalcomEventType, { calcomUserId }: Connection): EventTypeReason | undefined {
  if (eventType.ownerId !== calcomUserId) return "other_owner";
  if (eventType.hasSeats) return "seats";
  if (eventType.isRecurring) return "recurring";
  // Another payment app would charge the booker a second time.
  if (eventType.hasPaymentApp) return "other_app";
  if (!eventType.requiresEmail) return "no_email";
  return undefined;
}

function hasOurPolicy({ confirmationPolicy: policy }: CalcomEventType) {
  return (
    "type" in policy &&
    policy.type === ourPolicy.type &&
    policy.blockUnconfirmedBookingsInBooker &&
    !policy.allowHostCalendarConfirmation
  );
}

/** Undefined when the type has our policy and our price line already. */
function buildOurPatch({ connection, row }: RowRun, eventType: CalcomEventType) {
  const priceLine = buildPriceLine({ ...row, locale: connection.locale });
  const description = putPriceLine(eventType.description, priceLine);
  const patch = {
    ...(!hasOurPolicy(eventType) && { confirmationPolicy: ourPolicy }),
    ...(description !== eventType.description && { description }),
  };
  return Object.keys(patch).length > 0 ? patch : undefined;
}

/** Undefined when the type is gone in Cal.com, see `readKnown`. */
function findEventType({ row, eventTypeId, calcom }: Run) {
  return readKnown(row ?? {}, String(eventTypeId), () => calcom.getEventType(eventTypeId));
}

/** The event type when it can take payments now, else the reason why not. */
async function readEligible(
  run: Run,
): Promise<{ eventType: CalcomEventType; reason?: undefined } | { eventType?: undefined; reason: EventTypeReason }> {
  const eventType = await findEventType(run);
  if (!eventType) return { reason: "deleted" };
  const reason = findIneligibility(eventType, run.connection);
  return reason ? { reason } : { eventType };
}

function parseSettings(settings: unknown) {
  const { data, error } = settingsSchema.safeParse(settings);
  return data ?? { refusal: { status: 400, error: error?.issues[0]?.message ?? "Check the settings." } };
}

/**
 * Turns MONEI payments on and off for the event types of a connection: our confirmation policy, our
 * price line and our webhook in Cal.com, and the event type's row. Each run holds the type's lock.
 * The merchant's calls return a refusal to show, or undefined when done; a Cal.com failure is
 * thrown, and what it left open is finished by the sweep.
 */
export function createEventTypeSetup({
  env,
  secrets,
  connections,
  locks,
  eventTypes,
  claims,
  openCalcomFor,
}: {
  env: Env;
  secrets: ReturnType<typeof createSecrets>;
  connections: Connections;
  locks: ReturnType<typeof createLocks>;
  eventTypes: ReturnType<typeof createEventTypes>;
  claims: Pick<Claims, "claimWaiting">;
  openCalcomFor: ReturnType<typeof createCalcomAccess>["openCalcomFor"];
}) {
  /** Work on one event type: see `runOnConnection`. */
  async function runLocked<T>(
    { connectionId, eventTypeId }: Target,
    deadline: Deadline,
    run: (run: Run) => Promise<T>,
  ) {
    return runOnConnection({ connections, locks }, { connectionId, key: `et#${eventTypeId}` }, async (connection) => {
      const calcom = await openCalcomFor(connection, deadline);
      const row = await eventTypes.get(connectionId, eventTypeId);
      return run({ connection, eventTypeId, calcom, row });
    });
  }

  /** `workAt`: see `eventTypes.save`. The failed tries are over, unless `changes` says otherwise. */
  async function save(run: RowRun, changes: Partial<EventTypeFields>, options?: { workAt: number }) {
    const { connection, eventTypeId, row } = run;
    run.row = await eventTypes.save({ ...connection, eventTypeId }, row, { ...row, ...noTries, ...changes }, options);
  }

  async function postpone(run: RowRun, fields: Partial<EventTypeFields> = {}) {
    const { connection, eventTypeId, row } = run;
    const { changes, isAlertDue } = buildFailedTry(row, { kind: "event_type_stuck" });
    if (isAlertDue) {
      log("critical", "event_type_stuck", { connectionId: connection.connectionId, eventTypeId: String(eventTypeId) });
    }
    await save(run, { ...changes, ...fields }, { workAt: computeRetryTime(row.attempts) });
  }

  async function listOurWebhooks({ connection, eventTypeId, calcom }: Run) {
    const subscriberUrl = `${env.PUBLIC_BASE_URL}/api/webhooks/calcom/${connection.connectionId}`;
    const webhooks = await calcom.listEventTypeWebhooks(eventTypeId);
    return { subscriberUrl, ours: webhooks.filter((webhook) => webhook.subscriberUrl === subscriberUrl) };
  }

  async function deleteWebhooks({ eventTypeId, calcom }: Run, webhooks: { id: string }[]) {
    for (const { id } of webhooks) {
      try {
        await calcom.deleteEventTypeWebhook(eventTypeId, id);
      } catch (error) {
        // The merchant can delete it at the same moment.
        if (!isCalcomNotFound(error)) throw error;
      }
    }
  }

  /** Leaves exactly one working webhook of ours. */
  async function keepOneWebhook(run: Run) {
    const { connection, eventTypeId, calcom } = run;
    const { subscriberUrl, ours } = await listOurWebhooks(run);
    // The merchant can switch a webhook off or change its triggers in Cal.com.
    const kept = ours.find(
      ({ active, triggers }) => active && WEBHOOK_TRIGGERS.every((trigger) => triggers.includes(trigger)),
    );
    // Before a create: Cal.com refuses a second webhook with one URL.
    await deleteWebhooks(run, ours.filter((webhook) => webhook !== kept));
    if (kept) return;
    const secret = await secrets.decrypt(connection.webhookSecret);
    await calcom.createEventTypeWebhook(eventTypeId, { subscriberUrl, secret });
  }

  async function patchOurFields(run: RowRun, eventType: CalcomEventType) {
    const patch = buildOurPatch(run, eventType);
    if (patch) await run.calcom.patchEventType(run.eventTypeId, patch);
  }

  /**
   * Puts the type back as the merchant had it, on a `restoring` row. Each step can run again, and a
   * failed one leaves the row `restoring`. The policy goes first: from then on no new booking waits
   * for us, so one list finds every booking that still does. The webhook goes after that list, as it is
   * the sign that a booking of the type changed.
   */
  async function restore(run: RowRun) {
    const { connection, eventTypeId, calcom } = run;
    const eventType = await findEventType(run);
    if (eventType) {
      const original = run.row.original?.confirmationPolicy;
      if (original && !isDeepStrictEqual(eventType.confirmationPolicy, original)) {
        await calcom.patchEventType(eventTypeId, { confirmationPolicy: original });
      }
      await claims.claimWaiting({ connection, eventType: run.row }, calcom);
      // The list takes time, and the merchant can have saved another text since the first read.
      const current = (await findEventType(run)) ?? eventType;
      const description = removePriceLine(current.description);
      if (description !== current.description) await calcom.patchEventType(eventTypeId, { description });
      await deleteWebhooks(run, (await listOurWebhooks(run)).ours);
    }
    if (run.row.reason === undefined) return eventTypes.remove(run.row);
    await save(run, { status: "stopped", original: undefined, releasedAt: undefined });
  }

  /** `reason`: why the type cannot take payments; without one, the merchant turned them off. */
  async function stop(run: RowRun, reason?: EventTypeReason) {
    const { connectionId, disconnectedAt } = run.connection;
    const now = Date.now();
    // A disconnect since the run began found the lock held, and payments went off at its time.
    const releasedNow = disconnectedAt ?? (await connections.get(connectionId))?.disconnectedAt ?? now;
    // Before the first call to Cal.com, which can work and give no answer. A second disable moves it no later.
    const releasedAt = run.row.releasedAt ?? Math.min(releasedNow, now);
    await save(run, { status: "restoring", reason, releasedAt });
    await restore(run);
  }

  /**
   * Completes an `enabling` row. When Cal.com refuses, the type is put back and the refusal is
   * returned. A call with no clear answer may have worked, so it is thrown and the row stays
   * `enabling`: an undo now could miss a webhook that appears later.
   */
  async function finishSetup(run: RowRun, eventType: CalcomEventType): Promise<CalcomError | undefined> {
    try {
      await patchOurFields(run, eventType);
      await keepOneWebhook(run);
    } catch (error) {
      if (!(error instanceof CalcomError) || error.kind === "retryable") throw error;
      await stop(run);
      return error;
    }
    await save(run, { status: "ok" });
    return undefined;
  }

  /** Bookings can go through without a payment, so a type that stays broken is stuck. */
  async function markBroken(run: RowRun, error: CalcomError) {
    logRefusal("event_type_broken", run, error);
    await postpone(run, { status: "broken", reason: "refused" });
  }

  /**
   * Puts our fields back on a type that is on. When Cal.com refuses, the type stays on as `broken`: an
   * undo here would make every later booking free.
   */
  async function repair(run: RowRun, eventType: CalcomEventType) {
    try {
      await patchOurFields(run, eventType);
      await keepOneWebhook(run);
    } catch (error) {
      if (!isCalcomRefusal(error)) throw error;
      return markBroken(run, error);
    }
    await save(run, { title: eventType.title, status: "ok", reason: undefined });
  }

  /**
   * New settings for a type that is on. A booking can come at any moment and takes the settings of the
   * row, so the row gets the new ones only when Cal.com shows the new price. Bookings made before keep
   * the old ones. After a failure the row is as before, and the next sweep repairs the type with it.
   */
  async function changeSettings(run: RowRun, eventType: CalcomEventType, settings: EventTypeSettings) {
    await save(run, run.row, { workAt: Date.now() });
    await keepOneWebhook(run);
    const changed = { ...run, row: { ...run.row, ...settings } };
    try {
      await patchOurFields(changed, eventType);
    } catch (error) {
      if (isCalcomRefusal(error)) throw error;
      // A call with no answer may have worked.
      const found = await findEventType(run);
      if (!found || buildOurPatch(changed, found)) throw error;
    }
    await save(run, { ...settings, title: eventType.title, status: "ok", reason: undefined });
  }

  /** Moves a row on by its status. */
  async function advance(run: RowRun) {
    const { connection, row } = run;
    if (row.status === "restoring") return restore(run);
    // The disconnect restores every type. One that a held lock kept from it would hold each booking,
    // and after the purge nobody could answer them.
    if (connection.disconnectedAt !== undefined) return stop(run);

    let found: Awaited<ReturnType<typeof readEligible>>;
    try {
      found = await readEligible(run);
    } catch (error) {
      if (row.status === "enabling" || isCalcomNotFound(error) || !isCalcomRefusal(error)) throw error;
      return markBroken(run, error);
    }
    const { eventType, reason } = found;
    if (!eventType) return stop(run, reason);
    if (row.status !== "enabling") return repair(run, eventType);
    const refused = await finishSetup(run, eventType);
    if (refused) logRefusal("event_type_setup_refused", run, refused);
  }

  return {
    /** The merchant's event types; `reason` says why one cannot take payments. */
    async listEligible(connection: Connection, deadline: Deadline) {
      const calcom = await openCalcomFor(connection, deadline);
      return (await calcom.listEventTypes()).map((eventType) => ({
        id: eventType.id,
        title: eventType.title,
        reason: findIneligibility(eventType, connection),
      }));
    },

    /** Turns payments on with these settings, or changes the settings of a type that is on. */
    async enable(
      { settings, ...target }: Target & { settings: unknown },
      deadline: Deadline,
    ): Promise<Refusal | undefined> {
      const parsed = parseSettings(settings);
      if ("refusal" in parsed) return parsed.refusal;

      const outcome = await runLocked(target, deadline, async (run) => {
        const { connection, eventTypeId } = run;
        if (connection.disconnectedAt !== undefined) return lockRefusals.gone;
        if (connection.moneiKey === undefined) return { status: 409, error: "Add a MONEI API key first." };
        const found = await readEligible(run);
        if (!found.eventType) return { status: 409, error: reasonTexts[found.reason] };
        let { eventType } = found;
        if (hasRow(run) && (run.row.status === "ok" || run.row.status === "broken")) {
          await changeSettings(run, eventType, parsed);
          return undefined;
        }

        const { row: previous } = run;
        const now = Date.now();
        if (previous?.status === "restoring") {
          // The restore did not get to its list, and the new `enabledAt` hides the older bookings.
          await claims.claimWaiting({ connection, eventType: previous }, run.calcom);
          // As in `restore`: the merchant can have saved another text since the first read.
          eventType = (await findEventType(run)) ?? eventType;
        }
        const row = await eventTypes.save({ ...connection, eventTypeId }, previous, {
          ...parsed,
          title: eventType.title,
          enabledAt: previous?.status === "enabling" ? previous.enabledAt : now,
          // Our own policy is on the type after the first setup, so the first copy stays.
          original: previous?.original ?? { confirmationPolicy: eventType.confirmationPolicy },
          status: "enabling",
          attempts: 0,
        });
        const refused = await finishSetup({ ...run, row }, eventType);
        if (refused) throw refused;
        return undefined;
      });
      return typeof outcome === "string" ? lockRefusals[outcome] : outcome.value;
    },

    async disable(target: Target, deadline: Deadline): Promise<Refusal | undefined> {
      const outcome = await runLocked(target, deadline, async (run) => {
        if (!hasRow(run)) return;
        if (run.row.status === "stopped") return eventTypes.remove(run.row);
        await stop(run);
      });
      return typeof outcome === "string" ? lockRefusals[outcome] : undefined;
    },

    /**
     * For a row of the sweep: finishes a setup or a restore that stopped half way, puts our fields back
     * on a type that is on, and takes MONEI off a type that cannot take payments any more. The row and
     * the connection as read under the lock decide, as the index and the sweep's list are older. A held
     * lock leaves the row for the next sweep; a failure moves it back so that others get their turn.
     */
    async sweep(target: Target, deadline: Deadline) {
      await runLocked(target, deadline, async (run) => {
        if (!hasRow(run) || run.row.status === "stopped") return;
        // No Cal.com call can work before the merchant signs in again. The sweep reports the connection.
        if (run.connection.status === "needs_reconnect") {
          const { attempts } = run.row;
          return save(run, { attempts: attempts + 1 }, { workAt: computeRetryTime(attempts) });
        }
        try {
          await advance(run);
        } catch (error) {
          await postpone(run);
          throw error;
        }
      });
    },
  };
}

function logRefusal(event: string, { connection, eventTypeId }: Run, error: CalcomError) {
  log("warning", event, { connectionId: connection.connectionId, eventTypeId: String(eventTypeId) }, error);
}
