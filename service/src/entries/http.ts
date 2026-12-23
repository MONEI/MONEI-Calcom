import { createServer } from "node:http";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { Env } from "../env.ts";
import { logUnhandledRequest } from "../log.ts";
import { readRoutePattern, type Router } from "./router.ts";
import { serveConfigUi } from "./serveConfigUi.ts";

export function createNodeServer({ env, router }: { env: Env; router: Router }) {
  return createServer(async (incoming, outgoing) => {
    try {
      const method = incoming.method;
      const headers = new Headers();
      for (const [name, values] of Object.entries(incoming.headersDistinct)) {
        for (const value of values ?? []) {
          headers.append(name, value);
        }
      }

      const options: RequestInit = { method, headers };
      if (method !== "GET" && method !== "HEAD") {
        options.body = Readable.toWeb(incoming);
        options.duplex = "half";
      }

      const request = new Request(`${env.PUBLIC_BASE_URL}${incoming.url}`, options);
      const response = (await serveConfigUi(request)) ?? (await router(request));
      const responseHeaders = Object.fromEntries(response.headers);
      const cookies = response.headers.getSetCookie();
      if (cookies.length) {
        outgoing.setHeader("set-cookie", cookies);
        delete responseHeaders["set-cookie"];
      }
      outgoing.writeHead(response.status, responseHeaders);
      if (response.body) {
        await pipeline(Readable.fromWeb(response.body), outgoing);
      } else {
        outgoing.end();
      }
    } catch (error) {
      const path = incoming.url?.split("?", 1)[0] ?? "";
      logUnhandledRequest({ method: incoming.method, route: readRoutePattern(path) }, error);
      if (outgoing.headersSent) {
        outgoing.destroy();
      } else {
        outgoing.writeHead(500).end("Internal server error");
      }
    }
  });
}
