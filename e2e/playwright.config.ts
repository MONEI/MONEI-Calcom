import { existsSync } from "node:fs";
import { defineConfig } from "@playwright/test";

const envFile = new URL(".env", import.meta.url);
if (existsSync(envFile)) process.loadEnvFile(envFile);

export default defineConfig({
  testDir: "./specs",
  // Most of a run is waiting for a deadline or a sweep, and each spec has its own event type and time of day.
  workers: 10,
  fullyParallel: true,
  timeout: 300_000,
  reporter: [["list"], ["html", { open: "never" }]],
  use: {
    browserName: "chromium",
    locale: "en-US",
    actionTimeout: 20_000,
    screenshot: "only-on-failure",
    // A trace holds request bodies and cookies, and with them the keys and the sign-in.
    trace: "off",
    launchOptions: { executablePath: process.env.E2E_CHROMIUM_PATH || undefined },
  },
});
