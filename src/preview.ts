import type { AccessVerifier, HeaderReader } from "./access.ts";
import { ENV_ID_REGEX } from "./admin.ts";
import type { Config } from "./config.ts";
import type { Environments, UpstreamResult, UpstreamTarget } from "./environments.ts";
import type { LogsClient } from "./logs.ts";
import { bootFailedPage, coldStartPage, isBrowserNavigation, textPage, unavailablePage, type Page } from "./pages.ts";

export interface PreviewDeps {
  config: Config;
  environments: Environments;
  access: AccessVerifier;
  logs?: LogsClient;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const ENV_ID_PATTERN = ENV_ID_REGEX.source.slice(1, -1);

/** "pr-123.preview.example.com" -> "pr-123" (exactly one valid DNS label in front of the base domain). */
export function extractPreviewEnvId(hostname: string, baseDomain: string): string | null {
  const pattern = new RegExp(`^(${ENV_ID_PATTERN})\\.${escapeRegExp(baseDomain)}$`);
  const match = hostname.toLowerCase().match(pattern);
  return match ? match[1] : null;
}

/** Headers that describe one connection and must not be copied to the next hop (RFC 9110 §7.6.1). */
const HOP_BY_HOP = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

/** Already answered by this server ("100 Continue"), and not accepted by the fetch client. */
const ANSWERED_HERE = new Set(["expect"]);

/** Set by hatch; a client must not be able to supply its own values. */
const PROXY_OWNED = new Set(["host", "x-forwarded-host", "x-forwarded-proto", "x-aws-proxy-auth", "x-aws-proxy-port"]);

/**
 * The headers to send to the MicroVM for one client request: the client's own headers minus the
 * connection-level and proxy-owned ones, plus forwarding information and the MicroVM proxy token.
 */
export function forwardedHeaders(
  clientHeaders: Iterable<[string, string]>,
  publicHost: string | undefined,
  target: UpstreamTarget
): Array<[string, string]> {
  const entries = [...clientHeaders].map(([name, value]): [string, string] => [name.toLowerCase(), value]);
  // Headers the client declared as connection-specific are dropped as well.
  const listed = new Set(
    entries
      .filter(([name]) => name === "connection")
      .flatMap(([, value]) => value.split(","))
      .map((token) => token.trim().toLowerCase())
      .filter(Boolean)
  );

  const headers = entries.filter(
    ([name]) => !HOP_BY_HOP.has(name) && !ANSWERED_HERE.has(name) && !PROXY_OWNED.has(name) && !listed.has(name)
  );
  if (publicHost) headers.push(["x-forwarded-host", publicHost]);
  // Browsers always reach previews over HTTPS; TLS ends at the proxy in front of this server.
  headers.push(["x-forwarded-proto", "https"]);
  // Required by the AWS Lambda MicroVMs proxy (stripped before reaching the app).
  headers.push(["x-aws-proxy-auth", target.token]);
  headers.push(["x-aws-proxy-port", String(target.port)]);
  return headers;
}

export interface PreviewRequest {
  /** Hostname the client asked for, without the port. */
  hostname: string;
  method: string;
  /** Request target in origin form ("/path?query"). */
  target: string;
  header: HeaderReader;
  /** Idempotent and without a body, so it can be sent to the MicroVM a second time. */
  retryable: boolean;
}

/**
 * Everything that has to happen before a preview request may reach a MicroVM, shared by plain
 * requests (Hono) and protocol upgrades (raw sockets): resolve the environment from the hostname,
 * verify Cloudflare Access, then let the lifecycle boot / recover the MicroVM around `forward`.
 * Resolves with either the MicroVM's response or the page to answer with instead.
 */
export async function routePreview<T extends UpstreamResult>(
  deps: PreviewDeps,
  request: PreviewRequest,
  forward: (target: UpstreamTarget) => Promise<T>
): Promise<{ upstream: T } | { page: Page }> {
  const { config, environments, access } = deps;

  const envId = extractPreviewEnvId(request.hostname, config.previewBaseDomain);
  if (!envId) {
    if (request.target === "/healthz") return { page: textPage(200, "ok") };
    return { page: textPage(400, "Invalid preview host") };
  }

  const allowed = await access.verifyPreview(request.header);
  if (!allowed.ok) {
    return { page: textPage(allowed.status, allowed.message) };
  }

  const browserNavigation = isBrowserNavigation(request.method, request.header);
  const outcome = await environments.serve(envId, { browserNavigation, retryable: request.retryable }, forward);

  switch (outcome.kind) {
    case "upstream":
      return { upstream: outcome.result };
    case "not-registered":
      return { page: textPage(404, "Preview environment is not built yet.") };
    case "starting":
      return { page: coldStartPage(request.hostname, outcome.retryAfterSeconds) };
    case "unavailable":
      return {
        page: browserNavigation
          ? bootFailedPage(request.hostname, outcome.retryAfterSeconds)
          : unavailablePage(outcome.retryAfterSeconds),
      };
  }
}
