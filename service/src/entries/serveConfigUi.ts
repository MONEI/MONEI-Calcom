import { open } from "node:fs/promises";
import path from "node:path";

const dist = new URL("../../ui/dist/", import.meta.url);
const contentTypes = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".woff2": "font/woff2",
};
const policy = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "font-src 'self'",
  "img-src 'self' data:",
  "connect-src 'self'",
  "base-uri 'none'",
  "form-action 'none'",
].join("; ");

export async function serveConfigUi(request: Request) {
  if (request.method !== "GET" && request.method !== "HEAD") return;
  const suffix = new URL(request.url).pathname.slice(1);
  if (suffix && !/^assets\/[\w.-]+$/.test(suffix)) return;

  const filename = suffix || "index.html";
  const extension = path.extname(filename);
  if (!Object.hasOwn(contentTypes, extension)) return;
  const file = await open(new URL(filename, dist)).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return;
    throw error;
  });
  if (!file) return;

  const body = request.method === "HEAD" ? null : file.readableWebStream({ autoClose: true });
  if (!body) await file.close();
  return new Response(body, {
    headers: {
      "content-type": contentTypes[extension as keyof typeof contentTypes],
      "cache-control": suffix ? "public, max-age=31536000, immutable" : "no-cache",
      "content-security-policy": policy,
      "x-content-type-options": "nosniff",
    },
  });
}
