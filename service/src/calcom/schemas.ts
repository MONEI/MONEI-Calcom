import { z } from "zod";

// Only the fields the connector reads: a change in any other field must not block a booking read.

const time = z.iso.datetime({ offset: true }).transform((value) => Date.parse(value));
const optionalText = z.string().nullish().transform((value) => value || undefined);

/** The envelope of every reply except the token endpoint's. */
export const envelopeSchema = z.object({ status: z.literal("success"), data: z.unknown() });

export const tokensSchema = z
  .object({ access_token: z.string().min(1), refresh_token: z.string().min(1) })
  .transform((tokens) => ({ accessToken: tokens.access_token, refreshToken: tokens.refresh_token }));

export const tokenErrorSchema = z.object({ error: z.string() });

export const meSchema = z.object({ id: z.number(), email: z.string(), locale: optionalText });

const confirmationPolicySchema = z.union([
  z.object({ disabled: z.literal(true) }),
  z.object({
    type: z.enum(["always", "time"]),
    noticeThreshold: z.object({ unit: z.enum(["minutes", "hours"]), count: z.number() }).optional(),
    blockUnconfirmedBookingsInBooker: z.boolean(),
    // Cal.com leaves `false` out of its replies, but a PATCH that leaves it out keeps the old value.
    allowHostCalendarConfirmation: z.boolean().default(false),
  }),
]);

// Cal.com shows an option that is off as `{disabled: true}`, null or no field at all.
const option = z
  .object({ disabled: z.boolean().optional() })
  .nullish()
  .transform((value) => value != null && !value.disabled);

const appSchema = z
  .object({ enabled: z.boolean().optional().catch(undefined), price: z.number().optional().catch(undefined) })
  .catch({});

/**
 * Whether another app takes money for the type. Cal.com keeps the settings of an app that is switched
 * off, and the type's own `price` with them. Apps without a price, such as analytics, take none.
 */
function hasPaymentApp(price: number, apps: z.output<typeof appSchema>[]) {
  const priced = apps.filter((app) => app.price !== undefined && app.price > 0);
  return priced.length > 0 ? priced.some(({ enabled }) => enabled !== false) : price > 0;
}

export const eventTypeSchema = z
  .object({
    id: z.number(),
    title: z.string(),
    description: z.string().nullish(),
    ownerId: z.number().nullish(),
    price: z.number(),
    metadata: z.object({ apps: z.record(z.string(), appSchema).nullish() }).nullish(),
    seats: option,
    recurrence: option,
    confirmationPolicy: confirmationPolicySchema.nullish(),
    bookingFields: z.array(
      z.object({ field: z.string(), required: z.boolean().optional(), hidden: z.boolean().optional() }),
    ),
  })
  .transform((eventType) => {
    const emailField = eventType.bookingFields.find(({ field }) => field === "email");
    return {
      id: eventType.id,
      title: eventType.title,
      description: eventType.description ?? "",
      ownerId: eventType.ownerId ?? undefined,
      hasPaymentApp: hasPaymentApp(eventType.price, Object.values(eventType.metadata?.apps ?? {})),
      hasSeats: eventType.seats,
      isRecurring: eventType.recurrence,
      /** False for a type that takes a phone number only. */
      requiresEmail: emailField?.required === true && !emailField.hidden,
      confirmationPolicy: eventType.confirmationPolicy ?? { disabled: true as const },
    };
  });

/** The reply also has the webhook secret; it is dropped here, so no caller can log it. */
export const webhookSchema = z.object({
  // The spec types the id as a number and the delete path as a string; Cal.com's database has a string.
  id: z.union([z.string().min(1), z.number()]).transform(String),
  subscriberUrl: z.string(),
  active: z.boolean(),
  triggers: z.array(z.string()),
});

function isSameEmail(left: string, right: string | undefined) {
  return left.toLowerCase() === right?.toLowerCase();
}

export const bookingSchema = z
  .object({
    uid: z.string(),
    status: z.enum(["pending", "accepted", "rejected", "cancelled", "awaiting_host"]),
    start: time,
    createdAt: time,
    updatedAt: time.nullish(),
    // Null when the event type is deleted. `eventTypeId` is deprecated.
    eventType: z.object({ id: z.number() }).nullish(),
    // Cal.com puts "unknown" for a host whose account is gone.
    hosts: z.array(z.object({ id: z.union([z.number(), z.string()]) })),
    attendees: z.array(z.object({ email: z.string(), timeZone: z.string(), language: optionalText })),
    // The answers to the booking form.
    bookingFieldsResponses: z.object({ email: z.string().optional().catch(undefined) }).nullish().catch(undefined),
    rescheduledFromUid: optionalText,
    rescheduledToUid: optionalText,
  })
  .transform(({ eventType, hosts, updatedAt, attendees, bookingFieldsResponses, ...booking }) => ({
    ...booking,
    updatedAt: updatedAt ?? undefined,
    eventTypeId: eventType?.id,
    hostIds: hosts.map(({ id }) => id),
    // The attendees have no fixed order, and the guests of the booker are attendees too.
    booker: attendees.find(({ email }) => isSameEmail(email, bookingFieldsResponses?.email)) ?? attendees.at(0),
  }));

/** The bookings are parsed one by one: one that we cannot read must not hide the others. */
export const bookingsPageSchema = z.object({
  status: z.literal("success"),
  data: z.array(z.unknown()),
  pagination: z.object({ nextCursor: z.string().nullable(), hasMore: z.boolean() }),
});

export type CalcomTokens = z.output<typeof tokensSchema>;
export type CalcomConfirmationPolicy = z.output<typeof confirmationPolicySchema>;
export type CalcomEventType = z.output<typeof eventTypeSchema>;
export type CalcomBooking = z.output<typeof bookingSchema>;
