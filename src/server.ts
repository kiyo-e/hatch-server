import http, { type IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { getRequestListener } from "@hono/node-server";
import { createApp } from "./app.ts";
import { textPage } from "./pages.ts";
import { routePreview, type PreviewDeps } from "./preview.ts";
import { relayUpgrade, requestUpgrade, sendPageOnSocket } from "./websocket.ts";

/** Upgraded connections (WebSockets) leave the HTTP server's own bookkeeping, so they are tracked here. */
const upgradedSockets = new WeakMap<http.Server, Set<Duplex>>();

/**
 * Stop accepting connections and let in-flight requests finish. Whatever is still open after
 * `graceMs` (long-lived streams, WebSockets) is cut so the process can exit.
 */
export async function shutdownServer(server: http.Server, graceMs: number): Promise<void> {
  const closed = new Promise<void>((resolve) => server.close(() => resolve()));
  server.closeIdleConnections();
  const force = setTimeout(() => {
    server.closeAllConnections();
    for (const socket of upgradedSockets.get(server) ?? []) socket.destroy();
  }, graceMs);
  await closed;
  clearTimeout(force);
}

/** Hostname of the Host header without the port, lowercased. */
function requestHostname(req: IncomingMessage): string {
  const host = (req.headers.host ?? "").toLowerCase();
  // Bracketed IPv6 literals keep their colons; anything else loses a trailing :port.
  return host.startsWith("[") ? host.slice(0, host.indexOf("]") + 1) : host.replace(/:\d+$/, "");
}

/**
 * The Node.js server around the Hono app. Every HTTP request is handled by Hono; the server itself
 * only adds what a fetch handler cannot do: relaying protocol upgrades (WebSocket) to the MicroVM.
 */
export function createServer(deps: PreviewDeps): http.Server {
  const { config } = deps;
  const sockets = new Set<Duplex>();

  async function handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): Promise<void> {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    socket.on("error", () => socket.destroy());
    try {
      const hostname = requestHostname(req);
      // The Management API and Admin UI have no upgradable endpoints, and only origin-form targets are relayed.
      if (hostname === config.apiHostname || !req.url?.startsWith("/")) {
        sendPageOnSocket(socket, textPage(404, "Not Found"));
        return;
      }
      const routed = await routePreview(
        deps,
        {
          hostname,
          method: req.method ?? "GET",
          target: req.url,
          header: (name) => {
            const value = req.headers[name.toLowerCase()];
            return Array.isArray(value) ? value.join(", ") : value;
          },
          retryable: true,
        },
        (target) => requestUpgrade(req, target)
      );
      if ("page" in routed) {
        sendPageOnSocket(socket, routed.page);
      } else {
        relayUpgrade(routed.upstream, socket, head);
      }
    } catch (err) {
      console.error(`[server] upgrade ${req.headers.host}${req.url} failed:`, err);
      socket.destroy();
    }
  }

  const server = http.createServer(getRequestListener(createApp(deps).fetch));
  server.on("upgrade", (req, socket, head) => void handleUpgrade(req, socket, head));
  upgradedSockets.set(server, sockets);

  // Proxied uploads and streams may run for a long time; only the request head is time-limited.
  server.requestTimeout = 0;
  server.headersTimeout = 60_000;
  // Outlive the idle timeout of the proxy in front, so it never reuses a connection we just closed.
  server.keepAliveTimeout = 120_000;
  return server;
}
