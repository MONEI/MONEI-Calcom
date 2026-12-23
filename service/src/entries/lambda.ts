import type { APIGatewayProxyEventV2, APIGatewayProxyStructuredResultV2, ScheduledEvent } from "aws-lambda";
import { createTable } from "../db/table.ts";
import { readEnv } from "../env.ts";
import { createAppContext } from "../handlers/context.ts";
import { runSweep } from "../handlers/sweep.ts";
import { logUnhandledRequest } from "../log.ts";
import { createRouter, readRoutePattern } from "./router.ts";

const env = readEnv();
// The API and the sweep load this module; each uses one part of the context.
const ctx = createAppContext(env, createTable(env));
const router = createRouter(ctx);

export async function handler(event: APIGatewayProxyEventV2): Promise<APIGatewayProxyStructuredResultV2> {
  try {
    const { method } = event.requestContext.http;
    const headers = new Headers();
    for (const [name, value] of Object.entries(event.headers)) {
      if (value !== undefined) {
        headers.set(name, value);
      }
    }
    if (event.cookies?.length) {
      headers.set("cookie", event.cookies.join("; "));
    }
    const query = event.rawQueryString ? `?${event.rawQueryString}` : "";
    const body =
      event.isBase64Encoded && event.body !== undefined ? Buffer.from(event.body, "base64") : event.body;
    const response = await router(new Request(`${env.PUBLIC_BASE_URL}${event.rawPath}${query}`, { method, headers, body }));
    const responseHeaders = Object.fromEntries(response.headers);
    // API Gateway v2 sends each `cookies` entry as its own Set-Cookie; a joined header merges them.
    delete responseHeaders["set-cookie"];

    return {
      statusCode: response.status,
      headers: responseHeaders,
      cookies: response.headers.getSetCookie(),
      body: await response.text(),
    };
  } catch (error) {
    logUnhandledRequest(
      { method: event.requestContext.http.method, route: readRoutePattern(event.rawPath) },
      error,
    );
    return { statusCode: 500, body: "Internal server error" };
  }
}

export async function sweep(_event: ScheduledEvent) {
  await runSweep(ctx);
}
