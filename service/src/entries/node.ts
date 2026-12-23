import { createTable, ensureLocalTable } from "../db/table.ts";
import { readEnv } from "../env.ts";
import { createAppContext } from "../handlers/context.ts";
import { runSweep } from "../handlers/sweep.ts";
import { createNodeServer } from "./http.ts";
import { createRouter } from "./router.ts";

// The deployed schedule (serverless.yml) runs the sweep at the same rate.
const SWEEP_INTERVAL_MS = 5 * 60_000;

if (import.meta.main) {
  const env = readEnv();
  const table = createTable(env);
  if (env.STAGE === "local" && env.DYNAMODB_ENDPOINT) {
    await ensureLocalTable(table);
  }
  const ctx = createAppContext(env, table);
  createNodeServer({ env, router: createRouter(ctx) }).listen(env.PORT, "0.0.0.0");

  setInterval(() => {
    // The sweep logs its failure; an unhandled rejection would stop the dev server.
    runSweep(ctx).catch(() => undefined);
  }, SWEEP_INTERVAL_MS);
}
