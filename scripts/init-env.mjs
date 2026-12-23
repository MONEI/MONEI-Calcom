import { randomBytes } from "node:crypto";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { parseEnv } from "node:util";

const path = ".env";
const contents = existsSync(path) ? readFileSync(path, "utf8") : "";
const env = parseEnv(contents);

if (!env.ENCRYPTION_KEY) {
  const newline = contents && !contents.endsWith("\n") ? "\n" : "";
  appendFileSync(path, `${newline}ENCRYPTION_KEY=${randomBytes(32).toString("base64url")}\n`, { mode: 0o600 });
}
