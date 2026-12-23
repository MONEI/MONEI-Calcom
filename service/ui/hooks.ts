import { useCallback, useEffect, useRef, useState } from "react";
import { hasSessionEnded, readMessage } from "./api.ts";

/**
 * Runs one change at a time: "not_done" when it failed or another one was running. `after` runs also
 * when it failed: it can have been done in part.
 */
export type Run = (
  action: () => Promise<unknown>,
  texts: { doing: string; done?: string; after?: () => Promise<unknown> },
) => Promise<"done" | "not_done">;

export function useRun(onSessionEnded: () => void) {
  const [message, setMessage] = useState<{ kind: "doing" | "done" | "failed"; text: string }>();
  // A second click can come before the page shows the first one.
  const isRunning = useRef(false);

  const run: Run = async (action, { doing, done, after }) => {
    if (isRunning.current) return "not_done";
    isRunning.current = true;
    setMessage({ kind: "doing", text: doing });
    try {
      await action();
      await after?.();
      setMessage(done === undefined ? undefined : { kind: "done", text: done });
      return "done";
    } catch (error) {
      if (hasSessionEnded(error)) {
        onSessionEnded();
      } else {
        await after?.();
        setMessage({ kind: "failed", text: readMessage(error) });
      }
      return "not_done";
    } finally {
      isRunning.current = false;
    }
  };

  return { run, message, isBusy: message?.kind === "doing" };
}

/** Loads a list when the page opens. A failed reload keeps the list that was there. `load` must be stable. */
export function useList<T>(load: () => Promise<T>, onSessionEnded: () => void) {
  const [list, setList] = useState<T>();
  const [error, setError] = useState<string>();
  const [isLoading, setIsLoading] = useState(true);
  const latest = useRef(0);
  const endSession = useRef(onSessionEnded);
  endSession.current = onSessionEnded;

  const reload = useCallback(async () => {
    latest.current += 1;
    const turn = latest.current;
    setIsLoading(true);
    let result: { list: T } | { error: unknown };
    try {
      result = { list: await load() };
    } catch (error) {
      result = { error };
    }
    // A slow answer must not replace a newer one.
    if (turn !== latest.current) return;
    setIsLoading(false);
    if ("list" in result) {
      setList(result.list);
      setError(undefined);
    } else if (hasSessionEnded(result.error)) {
      endSession.current();
    } else {
      setError(readMessage(result.error));
    }
  }, [load]);

  useEffect(() => {
    void reload();
  }, [reload]);

  return { list, error, isLoading, reload };
}
