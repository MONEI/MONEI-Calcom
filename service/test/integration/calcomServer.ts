import nock from "nock";
import { calcomApi, readCalcomFixture } from "./apiServer.ts";
import { type Answer, createSteps } from "./steps.ts";

type Webhook = { id: string; subscriberUrl: string; active: boolean; triggers: string[]; secret: string };
type StoredType = { fields: Record<string, unknown>; webhooks: Webhook[] };
type Policy = { allowHostCalendarConfirmation?: boolean };
type Step = "read" | "patch" | "listWebhooks" | "createWebhook" | "deleteWebhook";

/** The merchant's own webhook of an event type. */
export const merchantWebhook: Webhook = {
  id: "merchant-hook",
  subscriberUrl: "https://merchant.example.test/hook",
  active: true,
  triggers: ["BOOKING_CREATED"],
  secret: "merchant-secret",
};

/**
 * Cal.com's event-type endpoints with stored event types, from its spec and its public source: a
 * PATCH keeps the fields it leaves out, `allowHostCalendarConfirmation: false` is missing in a
 * reply, and a second webhook with one URL gets a 409.
 */
export function mockCalcomEventTypes() {
  const types = new Map<number, StoredType>();
  const steps = createSteps<Step>();
  const calls: string[] = [];
  const { body: template } = readCalcomFixture("event-type");
  let webhookCount = 0;

  function show({ fields }: StoredType) {
    const { allowHostCalendarConfirmation, ...policy } = fields.confirmationPolicy as Policy;
    return {
      ...fields,
      confirmationPolicy: allowHostCalendarConfirmation ? { ...policy, allowHostCalendarConfirmation } : policy,
    };
  }

  async function answer(
    step: Step,
    request: Request,
    act: (type: StoredType, webhookId: string) => unknown,
  ): Promise<nock.ReplyFnResult> {
    const [, id, , webhookId = ""] = /event-types\/(\d+)(\/webhooks(?:\/(.+))?)?$/.exec(request.url) ?? [];
    const type = types.get(Number(id));
    // Also the types of earlier tests in the file, whose rows the sweep still finds.
    if (!type) return fail(404);
    calls.push(step);
    return steps.run(step, { id: String(id) }, fail, () => {
      const data = act(type, webhookId);
      return typeof data === "number" ? fail(data) : [200, { status: "success", data }];
    });
  }

  function fail(answered: Answer): nock.ReplyFnResult {
    if (answered === "no answer") throw new Error("socket hang up");
    return [answered, { status: "error", error: { code: "ERROR", message: "Fixture" } }];
  }

  nock(calcomApi)
    .persist()
    .get("/v2/event-types")
    .reply(200, () => ({ status: "success", data: [...types.values()].map(show) }))
    .get(/^\/v2\/event-types\/\d+$/)
    .reply((request: Request) => answer("read", request, show))
    .patch(/^\/v2\/event-types\/\d+$/)
    .reply(async (request: Request) => {
      const patch = (await request.clone().json()) as { confirmationPolicy?: Policy };
      return answer("patch", request, (type) => {
        const kept = (type.fields.confirmationPolicy as Policy).allowHostCalendarConfirmation;
        Object.assign(type.fields, patch);
        if (patch.confirmationPolicy && kept !== undefined) {
          type.fields.confirmationPolicy = { allowHostCalendarConfirmation: kept, ...patch.confirmationPolicy };
        }
        return show(type);
      });
    })
    .get(/^\/v2\/event-types\/\d+\/webhooks$/)
    .reply((request: Request) => answer("listWebhooks", request, ({ webhooks }) => webhooks))
    .post(/^\/v2\/event-types\/\d+\/webhooks$/)
    .reply(async (request: Request) => {
      const webhook = (await request.clone().json()) as Omit<Webhook, "id">;
      return answer("createWebhook", request, ({ webhooks }) => {
        if (webhooks.some(({ subscriberUrl }) => subscriberUrl === webhook.subscriberUrl)) return 409;
        webhookCount += 1;
        webhooks.push({ ...webhook, id: `hook-${webhookCount}` });
        return webhooks.at(-1);
      });
    })
    .delete(/^\/v2\/event-types\/\d+\/webhooks\/.+$/)
    .reply((request: Request) =>
      answer("deleteWebhook", request, (type, webhookId) => {
        const deleted = type.webhooks.find(({ id }) => id === webhookId);
        if (!deleted) return 404;
        type.webhooks = type.webhooks.filter((webhook) => webhook !== deleted);
        return deleted;
      }),
    );

  return {
    /** Adds an eligible type of the user, with the merchant's own webhook. */
    addType(id: number, ownerId: number, fields: Record<string, unknown> = {}) {
      const type: StoredType = {
        fields: { ...template.data, id, ownerId, confirmationPolicy: { disabled: true }, ...fields },
        webhooks: [merchantWebhook],
      };
      types.set(id, type);
      return type;
    },
    deleteType: (id: number) => types.delete(id),
    ...steps.controls,
    /** The steps called on known types since the last `takeCalls`. */
    takeCalls: () => calls.splice(0),
  };
}
