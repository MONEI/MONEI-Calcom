import { setTimeout as sleep } from "node:timers/promises";
import { isConditionCheckFailed } from "dynamodb-toolbox";
import { isTransactionCancelled } from "dynamodb-toolbox/entity/actions/transactWrite";

const CONFLICT_ATTEMPTS = 5;
const CONFLICT_DELAY_MS = 50;

/** The writes of a cancelled transaction whose own condition failed, by position. */
export function readFailedConditions(error: unknown): number[] {
  if (!isTransactionCancelled(error)) return [];
  return (error.CancellationReasons ?? []).flatMap(({ Code }, index) =>
    Code === "ConditionalCheckFailed" ? [index] : [],
  );
}

/** The stored item is not what the write expected. Another transaction on the item is not that. */
export function hasFailedCondition(error: unknown) {
  return isConditionCheckFailed(error) || readFailedConditions(error).length > 0;
}

function isTransactionConflict(error: unknown) {
  // A single write gets an exception of its own, not a cancelled transaction.
  if (error instanceof Error && error.name === "TransactionConflictException") return true;
  return (
    isTransactionCancelled(error) &&
    error.CancellationReasons?.some(({ Code }) => Code === "TransactionConflict") === true &&
    !hasFailedCondition(error)
  );
}

/**
 * Sends the write again while another transaction holds one of its items; the first transaction to
 * commit wins, so this says nothing about the write's own condition, which still throws.
 */
export async function retryTransactionConflict<T>(send: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await send();
    } catch (error) {
      if (!isTransactionConflict(error) || attempt === CONFLICT_ATTEMPTS) throw error;
      await sleep(Math.random() * CONFLICT_DELAY_MS * 2 ** attempt);
    }
  }
}

/** Runs a conditional write: "unchanged" when its condition failed. A transaction conflict is tried again. */
export async function writeIfConditionHolds(send: () => Promise<unknown>) {
  try {
    await retryTransactionConflict(send);
    return "written" as const;
  } catch (error) {
    if (hasFailedCondition(error)) return "unchanged" as const;
    throw error;
  }
}
