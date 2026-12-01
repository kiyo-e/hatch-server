import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import http from "node:http";
import v8 from "node:v8";
import vm from "node:vm";
import zlib from "node:zlib";
import { createFakeAws, ENV_OPTIONS } from "./helpers/fakes.mjs";
import { AUD, TEAM, installJwksEndpoint, makeKey, sign } from "./helpers/access-jwt.mjs";
import { AccessVerifier } from "../src/access.ts";
import { loadConfig } from "../src/config.ts";
import { Environments } from "../src/environments.ts";
import { extractPreviewEnvId } from "../src/preview.ts";
import { createServer, shutdownServer } from "../src/server.ts";
import { SqliteStore } from "../src/store-sqlite.ts";

// End-to-end over real sockets: client -> hatch server -> local stand-in for a MicroVM.

const jwks = installJwksEndpoint();
const key = await makeKey("k1");
jwks.keys = [key];

const listen = (server) =>
  new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));
/** Track every socket of a test server so it can be torn down even with upgraded connections open. */
function trackSockets(server) {
  const sockets = new Set();
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  });
  return () =>
    new Promise((resolve) => {
      for (const socket of sockets) socket.destroy();
      server.close(resolve);
    });
}

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

/** Encode one short WebSocket text frame (clients must mask, servers must not). */
function wsFrame(text, { masked }) {
  const payload = Buffer.from(text);
  assert.ok(payload.length < 126);
  if (!masked) return Buffer.concat([Buffer.from([0x81, payload.length]), payload]);
  const mask = crypto.randomBytes(4);
  return Buffer.concat([Buffer.from([0x81, 0x80 | payload.length]), mask, payload.map((b, i) => b ^ mask[i % 4])]);
}

function wsText(frame) {
  const masked = (frame[1] & 0x80) !== 0;
  const length = frame[1] & 0x7f;
  const payload = frame.subarray(masked ? 6 : 2, (masked ? 6 : 2) + length);
  return masked ? Buffer.from(payload.map((b, i) => b ^ frame[2 + (i % 4)])).toString() : payload.toString();
}

async function createWorld({ env = {}, upstreamHandler, envOptions = {} } = {}) {
  const world = { requests: [], handler: upstreamHandler ?? ((req, res) => res.end("ok")), wsMessages: [] };

  const upstream = http.createServer((req, res) => {
    world.requests.push({ method: req.method, url: req.url, headers: req.headers, rawHeaders: req.rawHeaders });
    world.handler(req, res);
  });
  upstream.on("upgrade", (req, socket) => {
    world.requests.push({ method: req.method, url: req.url, headers: req.headers, upgrade: true });
    if (world.rejectUpgrade) {
      socket.end("HTTP/1.1 403 Forbidden\r\nContent-Type: text/plain\r\nContent-Length: 6\r\n\r\nnope!\n");
      return;
    }
    const accept = crypto.createHash("sha1").update(req.headers["sec-websocket-key"] + WS_GUID).digest("base64");
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`
    );
    socket.write(wsFrame("welcome", { masked: false }));
    socket.on("data", (frame) => {
      const text = wsText(frame);
      world.wsMessages.push(text);
      socket.write(wsFrame(`echo:${text}`, { masked: false }));
    });
  });
  const closeUpstream = trackSockets(upstream);
  const upstreamPort = await listen(upstream);

  const config = loadConfig({
    AWS_REGION: "ap-northeast-1",
    API_HOSTNAME: "api.preview.example.com",
    PREVIEW_BASE_DOMAIN: "preview.example.com",
    CI_WEBHOOK_SECRET: "s3cret",
    ...env,
  });
  const store = new SqliteStore(":memory:");
  const aws = createFakeAws();
  aws.endpointFor = () => `http://127.0.0.1:${upstreamPort}`;
  const environments = new Environments(store, aws, {
    ...ENV_OPTIONS,
    targetPort: config.aws.targetPort,
    terminationPollIntervalMs: 1,
    ...envOptions,
  });
  const server = createServer({ config, environments, access: new AccessVerifier(config.access) });
  const port = await listen(server);

  Object.assign(world, {
    aws,
    store,
    environments,
    upstreamPort,
    port,
    async close() {
      await environments.settled();
      await shutdownServer(server, 0);
      await closeUpstream();
    },
    /** One HTTP request to the hatch server with an explicit Host header; resolves with the full response. */
    fetch(host, path = "/", { method = "GET", headers = {}, body } = {}) {
      return new Promise((resolve, reject) => {
        const req = http.request(
          { host: "127.0.0.1", port, method, path, headers: { Host: host, ...headers }, agent: false },
          (res) => {
            const chunks = [];
            res.on("data", (c) => chunks.push(c));
            res.on("end", () =>
              resolve({ status: res.statusCode, headers: res.headers, rawHeaders: res.rawHeaders, body: Buffer.concat(chunks), chunks })
            );
          }
        );
        req.on("error", reject);
        if (body && typeof body.pipe === "function") body.pipe(req);
        else req.end(body);
      });
    },
    /** Open a WebSocket-style upgrade through the hatch server. */
    upgrade(host, path = "/cable", headers = {}) {
      return new Promise((resolve, reject) => {
        const wsKey = crypto.randomBytes(16).toString("base64");
        const req = http.request({
          host: "127.0.0.1",
          port,
          path,
          agent: false,
          headers: {
            Host: host,
            Connection: "Upgrade",
            Upgrade: "websocket",
            "Sec-WebSocket-Version": "13",
            "Sec-WebSocket-Key": wsKey,
            ...headers,
          },
        });
        req.on("error", reject);
        req.on("upgrade", (res, socket, head) => resolve({ status: res.statusCode, headers: res.headers, socket, head, wsKey }));
        req.on("response", (res) => {
          const chunks = [];
          res.on("data", (c) => chunks.push(c));
          res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString() }));
        });
        req.end();
      });
    },
  });
  return world;
}

const PREVIEW = "pr-1.preview.example.com";
const API = "api.preview.example.com";
const nextData = (socket) => new Promise((resolve) => socket.once("data", resolve));

test("subdomain extraction matches valid preview hosts", () => {
  assert.equal(extractPreviewEnvId("pr-123.preview.example.com", "preview.example.com"), "pr-123");
  assert.equal(extractPreviewEnvId("PR-42.preview.example.com", "preview.example.com"), "pr-42");
  assert.equal(extractPreviewEnvId("a.b.preview.example.com", "preview.example.com"), null);
  assert.equal(extractPreviewEnvId("-bad.preview.example.com", "preview.example.com"), null);
  assert.equal(extractPreviewEnvId("preview.example.com", "preview.example.com"), null);
  assert.equal(extractPreviewEnvId("pr-1.previewXexample.com", "preview.example.com"), null);
});

test("end-to-end: register -> cold start page -> proxy -> destroy", async (t) => {
  const w = await createWorld();
  t.after(() => w.close());
  const ci = { "X-CI-Secret": "s3cret", "Content-Type": "application/json" };

  assert.equal((await w.fetch(PREVIEW, "/")).status, 404);

  const registered = await w.fetch(API, "/api/envs/pr-1/register", {
    method: "POST",
    headers: ci,
    body: JSON.stringify({ imageIdentifier: "img-v1" }),
  });
  assert.equal(registered.status, 200);

  // A browser navigation gets the auto-reloading page while the MicroVM boots in the background.
  const cold = await w.fetch(PREVIEW, "/dashboard", { headers: { Accept: "text/html", "Sec-Fetch-Mode": "navigate" } });
  assert.equal(cold.status, 503);
  assert.equal(cold.headers["retry-after"], "3");
  assert.match(cold.body.toString(), /Starting preview environment/);
  assert.match(cold.body.toString(), /pr-1\.preview\.example\.com/);
  await w.environments.settled();

  const warm = await w.fetch(PREVIEW, "/dashboard?tab=1", { headers: { Accept: "text/html", "Sec-Fetch-Mode": "navigate" } });
  assert.equal(warm.status, 200);
  assert.equal(warm.body.toString(), "ok");
  assert.equal(w.requests.at(-1).url, "/dashboard?tab=1");
  assert.equal(w.aws.count("run"), 1);

  const listed = JSON.parse((await w.fetch(API, "/api/envs", { headers: ci })).body.toString());
  assert.deepEqual(listed.envs.map((e) => [e.envId, e.state, e.url]), [["pr-1", "running", "https://pr-1.preview.example.com/"]]);

  const destroyed = await w.fetch(API, "/api/envs/pr-1/destroy", { method: "DELETE", headers: ci });
  assert.equal(destroyed.status, 200);
  assert.deepEqual(w.aws.terminated, ["mvm-1"]);
  assert.equal((await w.fetch(PREVIEW, "/")).status, 404);
});

test("proxy: sets the MicroVM and forwarding headers and never forwards client-supplied or hop-by-hop ones", async (t) => {
  const w = await createWorld();
  t.after(() => w.close());
  await w.environments.register("pr-1", "img-v1");

  await w.fetch(PREVIEW, "/x", {
    headers: {
      "X-aws-proxy-auth": "forged",
      "X-aws-proxy-port": "22",
      "X-Forwarded-Host": "evil.example.com",
      "X-Forwarded-Proto": "http",
      "X-Forwarded-For": "203.0.113.9",
      Cookie: "session=abc",
      Connection: "keep-alive, X-Internal",
      "X-Internal": "drop-me",
      "Proxy-Authorization": "Basic Zm9v",
    },
  });

  const { headers } = w.requests.at(-1);
  assert.equal(headers["x-aws-proxy-auth"], "jwe-mvm-1-1");
  assert.equal(headers["x-aws-proxy-port"], "8080");
  assert.equal(headers["x-forwarded-host"], PREVIEW);
  assert.equal(headers["x-forwarded-proto"], "https");
  assert.equal(headers["host"], `127.0.0.1:${w.upstreamPort}`);
  assert.equal(headers["x-forwarded-for"], "203.0.113.9");
  assert.equal(headers["cookie"], "session=abc");
  assert.equal(headers["x-internal"], undefined);
  assert.equal(headers["proxy-authorization"], undefined);
});

test("proxy: keeps the path and query, with dot segments resolved as a URL parser does", async (t) => {
  const w = await createWorld();
  t.after(() => w.close());
  await w.environments.register("pr-1", "img-v1");

  const cases = {
    "/caf%C3%A9?next=https://example.com/&q=%20x&y=%2F": "/caf%C3%A9?next=https://example.com/&q=%20x&y=%2F",
    "//double//slash?a=1&a=2": "//double//slash?a=1&a=2",
    "/a/../b/./c?q=1": "/b/c?q=1",
    "/?": "/",
  };
  for (const [sent, forwarded] of Object.entries(cases)) {
    await w.fetch(PREVIEW, sent);
    assert.equal(w.requests.at(-1).url, forwarded, sent);
  }
});

test("proxy: a compressed response reaches the client decoded, with matching headers", async (t) => {
  const text = "hello ".repeat(1000);
  const gzipped = zlib.gzipSync(text);
  const w = await createWorld({
    upstreamHandler: (_req, res) => {
      res.writeHead(200, { "Content-Encoding": "gzip", "Content-Type": "text/plain", "Content-Length": gzipped.length });
      res.end(gzipped);
    },
  });
  t.after(() => w.close());
  await w.environments.register("pr-1", "img-v1");

  // hatch asks the MicroVM for whatever its runtime can decode and hands the client the plain body;
  // the proxy in front (Cloudflare) compresses again for the browser.
  const res = await w.fetch(PREVIEW, "/", { headers: { "Accept-Encoding": "gzip" } });
  assert.equal(res.status, 200);
  assert.equal(res.body.toString(), text);
  assert.equal(res.headers["content-encoding"], undefined);
  assert.equal(res.headers["content-type"], "text/plain");
  assert.notEqual(res.headers["content-length"], String(gzipped.length));
  assert.match(w.requests.at(-1).headers["accept-encoding"], /gzip/);
});

test("proxy: keeps status, repeated headers and bodiless responses intact and does not follow redirects", async (t) => {
  const w = await createWorld({
    upstreamHandler: (req, res) => {
      if (req.url === "/cookies") {
        res.writeHead(200, [
          ["Set-Cookie", "a=1; Path=/"],
          ["Set-Cookie", "b=2; Path=/; HttpOnly"],
          ["X-Custom-Case", "Kept"],
        ]);
        res.end("ok");
      } else if (req.url === "/redirect") {
        res.writeHead(302, { Location: "https://elsewhere.example.com/login" });
        res.end();
      } else if (req.url === "/no-content") {
        res.writeHead(204);
        res.end();
      } else if (req.url === "/not-modified") {
        res.writeHead(304, { ETag: '"v1"' });
        res.end();
      } else if (req.url === "/teapot") {
        res.writeHead(418, "Short And Stout", { "Content-Type": "text/plain" });
        res.end("teapot");
      } else {
        res.writeHead(200, { "Content-Length": "5", "Content-Type": "text/plain" });
        res.end(req.method === "HEAD" ? undefined : "hello");
      }
    },
  });
  t.after(() => w.close());
  await w.environments.register("pr-1", "img-v1");

  const cookies = await w.fetch(PREVIEW, "/cookies");
  assert.deepEqual(cookies.headers["set-cookie"], ["a=1; Path=/", "b=2; Path=/; HttpOnly"]);
  assert.equal(cookies.headers["x-custom-case"], "Kept");

  const redirect = await w.fetch(PREVIEW, "/redirect");
  assert.equal(redirect.status, 302);
  assert.equal(redirect.headers.location, "https://elsewhere.example.com/login");

  assert.deepEqual([(await w.fetch(PREVIEW, "/no-content")).status, (await w.fetch(PREVIEW, "/no-content")).body.length], [204, 0]);
  const notModified = await w.fetch(PREVIEW, "/not-modified", { headers: { "If-None-Match": '"v1"' } });
  assert.deepEqual([notModified.status, notModified.headers.etag, notModified.body.length], [304, '"v1"', 0]);
  assert.equal(w.requests.at(-1).headers["if-none-match"], '"v1"');

  const teapot = await w.fetch(PREVIEW, "/teapot");
  assert.deepEqual([teapot.status, teapot.body.toString()], [418, "teapot"]);

  const head = await w.fetch(PREVIEW, "/page", { method: "HEAD" });
  assert.deepEqual([head.status, head.headers["content-length"], head.body.length], [200, "5", 0]);
});

test("proxy: streams responses as they are produced (e.g. server-sent events)", async (t) => {
  let finish;
  const w = await createWorld({
    upstreamHandler: (_req, res) => {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write("data: first\n\n");
      finish = () => res.end("data: last\n\n");
    },
  });
  t.after(() => w.close());
  await w.environments.register("pr-1", "img-v1");

  const first = await new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port: w.port, path: "/events", headers: { Host: PREVIEW }, agent: false }, (res) => {
      res.once("data", (chunk) => resolve({ res, chunk: chunk.toString() }));
    });
    req.on("error", reject);
    req.end();
  });
  // The first event arrives while the upstream response is still open.
  assert.equal(first.chunk, "data: first\n\n");
  const rest = new Promise((resolve) => {
    let text = "";
    first.res.on("data", (c) => (text += c));
    first.res.on("end", () => resolve(text));
  });
  finish();
  assert.equal(await rest, "data: last\n\n");
});

test("proxy: streams request bodies and does not retry requests that carry one", async (t) => {
  const received = [];
  const w = await createWorld({
    upstreamHandler: (req, res) => {
      const chunks = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        received.push(Buffer.concat(chunks));
        res.writeHead(403, { "Content-Type": "text/plain" });
        res.end("denied");
      });
    },
  });
  t.after(() => w.close());
  await w.environments.register("pr-1", "img-v1");

  const payload = crypto.randomBytes(3 * 1024 * 1024);
  const sized = await w.fetch(PREVIEW, "/upload", {
    method: "POST",
    headers: { "Content-Type": "application/octet-stream", "Content-Length": payload.length },
    body: payload,
  });
  assert.equal(sized.status, 403);
  assert.deepEqual(received[0], payload);
  assert.equal(w.requests.at(-1).headers["content-length"], String(payload.length));

  // Chunked upload without a Content-Length.
  const chunked = await w.fetch(PREVIEW, "/upload", {
    method: "PUT",
    headers: { "Transfer-Encoding": "chunked" },
    body: payload.subarray(0, 100_000),
  });
  assert.equal(chunked.status, 403);
  assert.deepEqual(received[1], payload.subarray(0, 100_000));

  // A 403 on a request with a body is returned as is: one upstream request each, one token in total.
  assert.equal(w.requests.length, 2);
  assert.equal(w.aws.count("token"), 1);
});

test("proxy: recovers from an expired token and from a terminated MicroVM", async (t) => {
  const w = await createWorld({
    upstreamHandler: (req, res) => {
      const token = req.headers["x-aws-proxy-auth"];
      if (w.mode === "expire-first-token" && token === "jwe-mvm-1-1") {
        res.writeHead(403);
        return res.end("expired");
      }
      if (w.mode === "vm-gone" && token.startsWith("jwe-mvm-1-")) {
        res.writeHead(410);
        return res.end("gone");
      }
      res.end(`served with ${token}`);
    },
  });
  t.after(() => w.close());
  await w.environments.register("pr-1", "img-v1");

  w.mode = "expire-first-token";
  const refreshed = await w.fetch(PREVIEW, "/");
  assert.deepEqual([refreshed.status, refreshed.body.toString()], [200, "served with jwe-mvm-1-2"]);

  w.mode = "vm-gone";
  w.aws.vmState = "TERMINATED";
  const replaced = await w.fetch(PREVIEW, "/");
  assert.equal(replaced.status, 200);
  assert.match(replaced.body.toString(), /^served with jwe-mvm-2-/);
  assert.equal(w.aws.count("run"), 2);
});

test("proxy: an answer held while the app starts survives garbage collection", async (t) => {
  // Node cancels the body of a fetch response once that response has been collected.
  v8.setFlagsFromString("--expose-gc");
  const gc = vm.runInNewContext("gc");
  const w = await createWorld({
    envOptions: { appStartPollIntervalMs: 20 },
    upstreamHandler: (req, res) => {
      if (w.requests.length <= 3) {
        res.writeHead(502, { "content-type": "text/plain" });
        return res.end("the app is not listening yet");
      }
      res.end("started");
    },
  });
  t.after(() => w.close());
  await w.environments.register("pr-1", "img-v1");

  // The state check gives the collector time to run between an answer and its disposal.
  const getMicroVmState = w.aws.getMicroVmState;
  w.aws.getMicroVmState = async (id) => {
    await new Promise((resolve) => setTimeout(resolve, 10));
    gc();
    await new Promise((resolve) => setTimeout(resolve, 10));
    return getMicroVmState(id);
  };

  const res = await w.fetch(PREVIEW, "/");
  assert.deepEqual([res.status, res.body.toString()], [200, "started"]);
});

test("proxy: answers 502 without AWS details when the MicroVM cannot be started or reached", async (t) => {
  const w = await createWorld();
  t.after(() => w.close());
  t.mock.method(console, "error", () => {});
  await w.environments.register("pr-1", "img-v1");
  w.aws.runError = new Error("RunMicrovm failed (402): ServiceQuotaExceededException secret-detail");

  const api = await w.fetch(PREVIEW, "/", { headers: { Accept: "application/json" } });
  assert.equal(api.status, 502);
  assert.equal(api.headers["retry-after"], "5");
  assert.doesNotMatch(api.body.toString(), /secret-detail|ServiceQuota/);

  const page = await w.fetch(PREVIEW, "/", { headers: { Accept: "text/html" } });
  assert.equal(page.status, 502);
  assert.match(page.body.toString(), /Failed to start preview environment/);
  assert.doesNotMatch(page.body.toString(), /secret-detail|ServiceQuota/);
  assert.equal(w.aws.count("run"), 1);

  // A recorded MicroVM whose endpoint refuses connections is reported the same way.
  const unreachable = await createWorld();
  t.after(() => unreachable.close());
  unreachable.aws.endpointFor = () => "http://127.0.0.1:1";
  await unreachable.environments.register("pr-1", "img-v1");
  assert.equal((await unreachable.fetch(PREVIEW, "/")).status, 502);
});

test("routing: unknown hosts are rejected, health checks answered, and /admin on a preview host goes to the app", async (t) => {
  const w = await createWorld();
  t.after(() => w.close());
  await w.environments.register("pr-1", "img-v1");

  assert.equal((await w.fetch("example.com", "/")).status, 400);
  assert.equal((await w.fetch("a.b.preview.example.com", "/")).status, 400);
  assert.equal((await w.fetch(`127.0.0.1:${w.port}`, "/healthz")).body.toString(), "ok");
  assert.equal((await w.fetch(API, "/healthz")).body.toString(), "ok");
  assert.equal(w.requests.length, 0);

  assert.equal((await w.fetch(`${PREVIEW}:8443`, "/admin")).status, 200);
  assert.equal(w.requests.at(-1).url, "/admin");
  assert.equal((await w.fetch(API, "/admin")).status, 503);
});

test("Access: previews require a valid JWT when CF_ACCESS_AUD is set, for requests and upgrades alike", async (t) => {
  const w = await createWorld({ env: { CF_ACCESS_TEAM_DOMAIN: TEAM, CF_ACCESS_AUD: AUD } });
  t.after(() => w.close());
  await w.environments.register("pr-1", "img-v1");

  assert.equal((await w.fetch(PREVIEW, "/")).status, 401);
  assert.equal((await w.fetch(PREVIEW, "/", { headers: { "Cf-Access-Jwt-Assertion": await sign(key, { aud: ["other"] }) } })).status, 403);
  const denied = await w.upgrade(PREVIEW);
  assert.equal(denied.status, 401);
  assert.equal(denied.socket, undefined);
  assert.equal(w.requests.length, 0);
  assert.equal(w.aws.count("run"), 0);

  const token = await sign(key);
  assert.equal((await w.fetch(PREVIEW, "/", { headers: { Cookie: `CF_Authorization=${token}` } })).status, 200);
  const allowed = await w.upgrade(PREVIEW, "/cable", { "Cf-Access-Jwt-Assertion": token });
  assert.equal(allowed.status, 101);
  allowed.socket.destroy();
});

test("WebSocket: relays the handshake and messages in both directions", async (t) => {
  const w = await createWorld();
  t.after(() => w.close());
  await w.environments.register("pr-1", "img-v1");

  // The upgrade itself boots the MicroVM (no cold-start page for WebSockets).
  const ws = await w.upgrade(PREVIEW, "/cable?room=1", { Origin: "https://pr-1.preview.example.com" });
  t.after(() => ws.socket.destroy());
  assert.equal(ws.status, 101);
  assert.equal(ws.headers.upgrade, "websocket");
  const expectedAccept = crypto.createHash("sha1").update(ws.wsKey + WS_GUID).digest("base64");
  assert.equal(ws.headers["sec-websocket-accept"], expectedAccept);

  const handshake = w.requests.at(-1);
  assert.equal(handshake.upgrade, true);
  assert.equal(handshake.url, "/cable?room=1");
  assert.equal(handshake.headers["x-aws-proxy-auth"], "jwe-mvm-1-1");
  assert.equal(handshake.headers["x-forwarded-host"], PREVIEW);
  assert.equal(handshake.headers["origin"], "https://pr-1.preview.example.com");

  // Server -> client (sent right after the handshake), then client -> server -> client.
  const welcome = ws.head.length > 0 ? ws.head : await nextData(ws.socket);
  assert.equal(wsText(welcome), "welcome");
  ws.socket.write(wsFrame("ping-1", { masked: true }));
  assert.equal(wsText(await nextData(ws.socket)), "echo:ping-1");
  ws.socket.write(wsFrame("ping-2", { masked: true }));
  assert.equal(wsText(await nextData(ws.socket)), "echo:ping-2");
  assert.deepEqual(w.wsMessages, ["ping-1", "ping-2"]);
});

test("WebSocket: a refused upgrade or an unknown environment is answered with a plain response", async (t) => {
  const w = await createWorld();
  t.after(() => w.close());
  await w.environments.register("pr-1", "img-v1");

  w.rejectUpgrade = true;
  const refused = await w.upgrade(PREVIEW);
  assert.deepEqual([refused.status, refused.body], [403, "nope!\n"]);

  const unknown = await w.upgrade("pr-404.preview.example.com");
  assert.equal(unknown.status, 404);
  assert.equal((await w.upgrade(API, "/api/envs")).status, 404);
});

test("Admin UI: destroy over the real listener accepts the browser's https origin", async (t) => {
  const w = await createWorld({ env: { CF_ACCESS_TEAM_DOMAIN: TEAM, CF_ACCESS_ADMIN_AUD: "admin-aud" } });
  t.after(() => w.close());
  await w.environments.register("pr-1", "img-v1");
  const headers = {
    "Cf-Access-Jwt-Assertion": await sign(key, { aud: ["admin-aud"] }),
    "Content-Type": "application/x-www-form-urlencoded",
  };

  const cross = await w.fetch(API, "/admin/envs/pr-1/destroy", { method: "POST", headers: { ...headers, Origin: "https://evil.example.com" } });
  assert.equal(cross.status, 403);
  const same = await w.fetch(API, "/admin/envs/pr-1/destroy", { method: "POST", headers: { ...headers, Origin: `https://${API}` } });
  assert.equal(same.status, 303);
  assert.equal((await w.environments.status("pr-1")).registered, false);
});

// --- Failure isolation: one broken connection must never take down the server that serves every preview ---

test("a client that disconnects mid-upload aborts the upstream request and the server keeps serving", async (t) => {
  let upstreamAborted;
  const aborted = new Promise((resolve) => (upstreamAborted = resolve));
  const w = await createWorld({
    upstreamHandler: (req, res) => {
      if (req.url !== "/upload") return res.end("ok");
      req.on("data", () => {});
      req.on("error", () => {});
      req.on("close", () => upstreamAborted(req.complete));
    },
  });
  t.after(() => w.close());
  t.mock.method(console, "error", () => {});
  await w.environments.register("pr-1", "img-v1");

  const req = http.request({
    host: "127.0.0.1",
    port: w.port,
    method: "POST",
    path: "/upload",
    agent: false,
    headers: { Host: PREVIEW, "Content-Length": 10 * 1024 * 1024 },
  });
  req.on("error", () => {});
  req.write(Buffer.alloc(64 * 1024));
  await new Promise((r) => setTimeout(r, 50));
  req.destroy();

  // The upstream sees the request end before the body was complete.
  assert.equal(await aborted, false);
  assert.equal((await w.fetch(PREVIEW, "/after")).status, 200);
});

test("a client that disconnects mid-response closes the upstream stream and the server keeps serving", async (t) => {
  let upstreamClosed;
  const closed = new Promise((resolve) => (upstreamClosed = resolve));
  const w = await createWorld({
    upstreamHandler: (req, res) => {
      if (req.url !== "/stream") return res.end("ok");
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write("data: first\n\n");
      res.on("close", () => upstreamClosed(res.writableFinished));
    },
  });
  t.after(() => w.close());
  await w.environments.register("pr-1", "img-v1");

  await new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port: w.port, path: "/stream", headers: { Host: PREVIEW }, agent: false }, (res) => {
      res.on("error", () => {});
      res.once("data", () => {
        req.destroy();
        resolve();
      });
    });
    req.on("error", reject);
    req.end();
  });

  // The never-ending upstream response is torn down instead of being left open.
  assert.equal(await closed, false);
  assert.equal((await w.fetch(PREVIEW, "/after")).status, 200);
});

test("an upstream that resets mid-response ends the client response and the server keeps serving", async (t) => {
  const w = await createWorld({
    upstreamHandler: (req, res) => {
      if (req.url !== "/reset") return res.end("ok");
      res.writeHead(200, { "Content-Type": "text/plain", "Content-Length": "1000" });
      res.write("partial");
      setTimeout(() => res.socket.destroy(), 20);
    },
  });
  t.after(() => w.close());
  await w.environments.register("pr-1", "img-v1");

  const outcome = await new Promise((resolve) => {
    const req = http.request({ host: "127.0.0.1", port: w.port, path: "/reset", headers: { Host: PREVIEW }, agent: false }, (res) => {
      let body = "";
      res.on("data", (c) => (body += c));
      res.on("end", () => resolve({ status: res.statusCode, body, complete: res.complete }));
      res.on("error", () => resolve({ status: res.statusCode, body, complete: false }));
      res.on("close", () => resolve({ status: res.statusCode, body, complete: res.complete }));
    });
    req.on("error", () => resolve({ complete: false }));
    req.end();
  });

  // The client is told the response was cut short, not handed a truncated body as if it were whole.
  assert.equal(outcome.status, 200);
  assert.equal(outcome.body, "partial");
  assert.equal(outcome.complete, false);
  assert.equal((await w.fetch(PREVIEW, "/after")).status, 200);
});

test("an Upgrade header without Connection: Upgrade is treated as a plain request", async (t) => {
  const w = await createWorld();
  t.after(() => w.close());
  await w.environments.register("pr-1", "img-v1");

  const res = await w.fetch(PREVIEW, "/cable", { headers: { Upgrade: "websocket" } });
  assert.deepEqual([res.status, res.body.toString()], [200, "ok"]);
  const forwarded = w.requests.at(-1);
  assert.equal(forwarded.upgrade, undefined);
  assert.equal(forwarded.headers.upgrade, undefined);
  assert.equal(forwarded.headers.connection?.toLowerCase().includes("upgrade") ?? false, false);
});

test("proxy: an upload announced with Expect: 100-continue (curl's default for large bodies) goes through", async (t) => {
  const received = [];
  const w = await createWorld({
    upstreamHandler: (req, res) => {
      const chunks = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        received.push(Buffer.concat(chunks));
        res.end("stored");
      });
    },
  });
  t.after(() => w.close());
  t.mock.method(console, "error", () => {});
  await w.environments.register("pr-1", "img-v1");

  const payload = crypto.randomBytes(200_000);
  const res = await new Promise((resolve, reject) => {
    const req = http.request({
      host: "127.0.0.1",
      port: w.port,
      method: "POST",
      path: "/upload",
      agent: false,
      headers: { Host: PREVIEW, Expect: "100-continue", "Content-Length": payload.length },
    });
    req.on("error", reject);
    // Like curl: send the body only once the server has said to go ahead.
    req.on("continue", () => req.end(payload));
    req.on("response", (r) => {
      const chunks = [];
      r.on("data", (c) => chunks.push(c));
      r.on("end", () => resolve({ status: r.statusCode, body: Buffer.concat(chunks).toString() }));
    });
  });

  assert.deepEqual([res.status, res.body], [200, "stored"]);
  assert.deepEqual(received[0], payload);
  assert.equal(w.requests.at(-1).headers.expect, undefined);
});
