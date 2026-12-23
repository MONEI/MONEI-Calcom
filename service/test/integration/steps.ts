import { setTimeout as sleep } from "node:timers/promises";
import type nock from "nock";

export type Answer = number | "no answer";
type Call = { id: string; body?: unknown };

/** The scripted side of a fake API: what it was asked, and what goes wrong in between. */
export function createSteps<Step extends string>() {
  const calls: ({ step: Step } & Call)[] = [];
  const failures: { step: Step; answer: Answer; isDone: boolean }[] = [];
  const outages = new Map<Step, Answer>();
  const delays: { step: Step; delayMs: number }[] = [];
  let interrupt: ((step: Step, id: string) => Promise<void> | void) | undefined;

  function take<T extends { step: Step }>(list: T[], step: Step) {
    const index = list.findIndex((entry) => entry.step === step);
    return index === -1 ? undefined : list.splice(index, 1)[0];
  }

  return {
    async run(
      step: Step,
      call: Call,
      fail: (answer: Answer) => nock.ReplyFnResult,
      act: () => nock.ReplyFnResult,
    ): Promise<nock.ReplyFnResult> {
      calls.push({ step, ...call });
      await interrupt?.(step, call.id);
      const delay = take(delays, step);
      if (delay) await sleep(delay.delayMs);
      const failure = take(failures, step);
      const outage = outages.get(step);
      if (!failure && outage !== undefined) return fail(outage);
      if (!failure) return act();
      if (failure.isDone) act();
      return fail(failure.answer);
    },
    controls: {
      /** The next call of `step` gets `answer`. `isDone`: the API did the work all the same. */
      failNext(step: Step, answer: Answer, { isDone = false } = {}) {
        failures.push({ step, answer, isDone });
      },
      /** Every call of `step` gets `answer`, until `endOutages`. */
      failEvery(step: Step, answer: Answer) {
        outages.set(step, answer);
      },
      endOutages: () => outages.clear(),
      delayNext(step: Step, delayMs: number) {
        delays.push({ step, delayMs });
      },
      /** Runs before the answer to each step, as an event that lands in the middle of a run. */
      interruptWith(handler: typeof interrupt) {
        interrupt = handler;
      },
      /** The ids that `step` was called with since the start of the test. */
      listCalls: (step: Step) => calls.filter((call) => call.step === step).map(({ id }) => id),
      getBodies: (step: Step) => calls.filter((call) => call.step === step).map(({ body }) => body),
    },
  };
}
