import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { readVariable } from "./env.ts";

const run = promisify(execFile);

/** Its errors can hold the script and what the page shows, so none of it leaves here. */
async function callBrowser(action: "read" | "run", input: string) {
  let output: string;
  try {
    ({ stdout: output } = await run(readVariable("E2E_MERCHANT_COMMAND"), [action, input], { timeout: 110_000 }));
  } catch {
    throw new Error(`The merchant's browser did not finish the "${action}"`);
  }
  return JSON.parse(output) as unknown;
}

/** GET of an app route with the merchant's session. */
export async function readApp<T>(path: string) {
  return (await callBrowser("read", path)) as T;
}

/** Runs `step` in a new tab with the settings page. It gets its values as `input`: it cannot use anything outside it. */
export async function runOnSettingsPage<Input, Output>(step: (input: Input) => Promise<Output>, input: Input) {
  const result = (await callBrowser("run", `(${step.toString()})(${JSON.stringify(input) ?? ""})`)) as
    | { value: Output }
    | { error: string };
  if ("error" in result) throw new Error(`The settings page: ${result.error}`);
  return result.value;
}
