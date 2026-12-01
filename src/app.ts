import { Hono, type Context } from "hono";
import { proxy } from "hono/proxy";
import { createApiApp } from "./api.ts";
import type { UpstreamResult, UpstreamTarget } from "./environments.ts";
import { normalizeEndpointUrl } from "./microvm.ts";
import { forwardedHeaders, routePreview, type PreviewDeps } from "./preview.ts";

/** A MicroVM response that has not been returned to the client yet. */
interface ProxiedResponse extends UpstreamResult {
  response: Response;
  /**
   * The response `fetch` returned. Node cancels the body of a fetch response that has been garbage
   * collected, and `response` holds only that body: without this reference, an answer that is held
   * for a while (the app is still starting) can no longer be read or discarded.
   */
  upstream: Response | undefined;
}

function requestHasBody(request: Request): boolean {
  if (request.headers.has("transfer-encoding")) return true;
  const length = Number.parseInt(request.headers.get("content-length") ?? "", 10);
  return Number.isFinite(length) && length > 0;
}

/** Idempotent requests without a body can be sent to the MicroVM a second time. */
function isReplayable(request: Request): boolean {
  const { method } = request;
  return (method === "GET" || method === "HEAD" || method === "OPTIONS") && !requestHasBody(request);
}

/**
 * Reverse-proxy one request to the MicroVM with Hono's proxy helper. The path and query are kept,
 * request and response bodies are streamed, and redirects are returned to the browser, not followed.
 */
async function forward(request: Request, target: UpstreamTarget): Promise<ProxiedResponse> {
  const incoming = new URL(request.url);
  const url = new URL(normalizeEndpointUrl(target.endpointUrl));
  url.pathname = incoming.pathname;
  url.search = incoming.search;

  const hasBody = requestHasBody(request);
  let upstream: Response | undefined;
  const response = await proxy(url, {
    customFetch: async (upstreamRequest) => (upstream = await fetch(upstreamRequest)),
    method: request.method,
    headers: forwardedHeaders(request.headers, request.headers.get("host") ?? undefined, target),
    body: hasBody ? request.body : undefined,
    duplex: hasBody ? "half" : undefined,
    redirect: "manual",
    // Aborts the upstream request when the client goes away.
    signal: request.signal,
  });

  return {
    status: response.status,
    response,
    upstream,
    discard: () => void response.body?.cancel().catch(() => {}),
  };
}

/**
 * The whole HTTP surface as one Hono app: the Management API and Admin UI on API_HOSTNAME, and a
 * reverse proxy to the matching MicroVM on every <envId>.<PREVIEW_BASE_DOMAIN>.
 *
 * Routing is by hostname, which is only known at runtime, so the top-level app dispatches on it.
 */
export function createApp(deps: PreviewDeps): Hono {
  const { config } = deps;
  const apiApp = createApiApp(deps);

  async function handlePreview(c: Context): Promise<Response> {
    const request = c.req.raw;
    const url = new URL(request.url);
    const routed = await routePreview(
      deps,
      {
        hostname: url.hostname,
        method: request.method,
        target: `${url.pathname}${url.search}`,
        header: (name) => c.req.header(name),
        retryable: isReplayable(request),
      },
      (target) => forward(request, target)
    );

    if ("upstream" in routed) {
      return routed.upstream.response;
    }
    const { page } = routed;
    return new Response(request.method === "HEAD" ? null : page.body, { status: page.status, headers: page.headers });
  }

  const app = new Hono();
  app.all("*", (c) => {
    if (new URL(c.req.url).hostname === config.apiHostname) {
      return apiApp.fetch(c.req.raw);
    }
    return handlePreview(c);
  });
  app.onError((err, c) => {
    console.error(`[app] ${c.req.method} ${c.req.url} failed:`, err);
    return c.text("Internal Server Error", 500);
  });
  return app;
}
