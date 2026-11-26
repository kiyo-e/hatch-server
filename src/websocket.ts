import http, { type IncomingMessage } from "node:http";
import https from "node:https";
import type { Duplex } from "node:stream";
import { pipeline } from "node:stream";
import type { UpstreamResult, UpstreamTarget } from "./environments.ts";
import { normalizeEndpointUrl } from "./microvm.ts";
import type { Page } from "./pages.ts";
import { forwardedHeaders } from "./preview.ts";

// Protocol upgrades (WebSocket) are the one thing Hono's fetch-based proxy cannot relay on Node.js:
// after the handshake the two TCP connections have to be joined byte for byte. This module does
// only that; everything before the handshake is shared with plain requests (see preview.ts).

/** The MicroVM's answer to an upgrade request. */
export interface UpgradeResponse extends UpstreamResult {
  response: IncomingMessage;
  /** Present when the MicroVM accepted the upgrade (status 101). */
  upgraded?: { socket: Duplex; head: Buffer };
}

function clientHeaders(req: IncomingMessage): Array<[string, string]> {
  const headers: Array<[string, string]> = [];
  for (let i = 0; i < req.rawHeaders.length; i += 2) {
    headers.push([req.rawHeaders[i], req.rawHeaders[i + 1]]);
  }
  return headers;
}

/** Send the client's upgrade request to the MicroVM and resolve with its handshake response. */
export function requestUpgrade(req: IncomingMessage, target: UpstreamTarget): Promise<UpgradeResponse> {
  const base = new URL(normalizeEndpointUrl(target.endpointUrl));
  const transport = base.protocol === "http:" ? http : https;

  return new Promise((resolve, reject) => {
    const headers: Record<string, string | string[]> = {};
    for (const [name, value] of forwardedHeaders(clientHeaders(req), req.headers.host, target)) {
      const existing = headers[name];
      headers[name] = existing === undefined ? value : [...(Array.isArray(existing) ? existing : [existing]), value];
    }
    headers["connection"] = "Upgrade";
    headers["upgrade"] = req.headers.upgrade ?? "websocket";

    const upstream = transport.request({
      protocol: base.protocol,
      hostname: base.hostname,
      port: base.port || undefined,
      method: req.method,
      path: req.url,
      headers,
    });

    // Stop waiting for the MicroVM if the client goes away before the handshake has finished.
    const abort = () => upstream.destroy();
    req.socket.once("close", abort);
    const settle = () => req.socket.off("close", abort);

    upstream.once("upgrade", (response, socket, head) => {
      settle();
      resolve({
        status: response.statusCode ?? 101,
        response,
        upgraded: { socket, head },
        discard: () => socket.destroy(),
      });
    });
    upstream.once("response", (response) => {
      settle();
      resolve({ status: response.statusCode ?? 502, response, discard: () => response.destroy() });
    });
    upstream.once("error", (err) => {
      settle();
      reject(err);
    });
    upstream.end();
  });
}

function writeHead(socket: Duplex, status: number, statusMessage: string, rawHeaders: string[]): void {
  const lines = [`HTTP/1.1 ${status} ${statusMessage}`];
  for (let i = 0; i < rawHeaders.length; i += 2) {
    lines.push(`${rawHeaders[i]}: ${rawHeaders[i + 1]}`);
  }
  socket.write(`${lines.join("\r\n")}\r\n\r\n`);
}

/** Answer an upgrade request with a plain HTTP response and close the connection. */
export function sendPageOnSocket(socket: Duplex, page: Page): void {
  const headers = Object.entries(page.headers).flat();
  headers.push("Content-Length", String(Buffer.byteLength(page.body)), "Connection", "close");
  writeHead(socket, page.status, http.STATUS_CODES[page.status] ?? "Error", headers);
  socket.end(page.body);
}

/**
 * Relay the MicroVM's handshake response to the client and, if it accepted the upgrade, pass bytes
 * through in both directions until either side closes.
 */
export function relayUpgrade(upstream: UpgradeResponse, client: Duplex, clientHead: Buffer): void {
  const { response, upgraded } = upstream;

  if (!upgraded) {
    // The MicroVM declined the upgrade and answered with an ordinary response.
    const headers: string[] = [];
    for (let i = 0; i < response.rawHeaders.length; i += 2) {
      const name = response.rawHeaders[i].toLowerCase();
      if (name === "connection" || name === "keep-alive" || name === "transfer-encoding") continue;
      headers.push(response.rawHeaders[i], response.rawHeaders[i + 1]);
    }
    headers.push("Connection", "close");
    writeHead(client, upstream.status, response.statusMessage ?? "", headers);
    pipeline(response, client, () => {});
    return;
  }

  writeHead(client, upstream.status, response.statusMessage ?? "Switching Protocols", response.rawHeaders);

  const { socket: server, head: serverHead } = upgraded;
  if (serverHead.length > 0) client.write(serverHead);
  if (clientHead.length > 0) server.write(clientHead);

  const close = () => {
    client.destroy();
    server.destroy();
  };
  client.on("error", close);
  server.on("error", close);
  client.on("close", close);
  server.on("close", close);
  client.pipe(server);
  server.pipe(client);
}
