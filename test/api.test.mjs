import test from "node:test";
import assert from "node:assert/strict";
import { createFakeAws, ENV_OPTIONS } from "./helpers/fakes.mjs";
import { AUD, TEAM, installJwksEndpoint, makeKey, sign } from "./helpers/access-jwt.mjs";
import { AccessVerifier } from "../src/access.ts";
import { previewUrl } from "../src/admin.ts";
import { createApiApp } from "../src/api.ts";
import { loadConfig } from "../src/config.ts";
import { Environments } from "../src/environments.ts";
import { describeStore } from "../src/store.ts";
import { SqliteStore } from "../src/store-sqlite.ts";

const jwks = installJwksEndpoint();
const key = await makeKey("k1");
jwks.keys = [key];

const SECRET = "test-secret";

/** The app as the server sees it: plain HTTP, with the public hostname in the Host header. */
function createWorld({
  apiHostname = "api.preview.example.com",
  previewBaseDomain = "preview.example.com",
  env = {},
  webhook,
  logs,
} = {}) {
  const config = loadConfig({
    AWS_REGION: "ap-northeast-1",
    API_HOSTNAME: apiHostname,
    PREVIEW_BASE_DOMAIN: previewBaseDomain,
    CI_WEBHOOK_SECRET: SECRET,
    ...env,
  });
  const store = new SqliteStore(":memory:");
  const aws = createFakeAws();
  const environments = new Environments(store, aws, {
    ...ENV_OPTIONS,
    previewBaseDomain,
    webhook,
    terminationPollIntervalMs: 1,
  });
  const app = createApiApp({ config, environments, access: new AccessVerifier(config.access), logs });
  const origin = `http://${apiHostname}`;
  return {
    config,
    store,
    aws,
    environments,
    request: (path, init = {}) => app.request(`${origin}${path}`, init),
    api: (path, init = {}) =>
      app.request(`${origin}${path}`, { ...init, headers: { "X-CI-Secret": SECRET, ...(init.headers ?? {}) } }),
  };
}

const json = (body) => ({ method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

// --- Management API ---

test("register: returns 400 when the JSON body is missing, malformed, or not an object", async () => {
  const w = createWorld();
  for (const body of ["not json", "[]", "null", '"text"']) {
    const res = await w.api("/api/envs/pr-1/register", { method: "POST", body });
    assert.equal(res.status, 400, body);
  }
  assert.equal(w.aws.calls.length, 0);
});

test("register: accepts imageIdentifier/imageId and rejects empty, oversized or non-string values with 400", async () => {
  const w = createWorld();
  assert.deepEqual(await (await w.api("/api/envs/pr-1/register", json({ imageIdentifier: "img-a" }))).json(), {
    ok: true,
    envId: "pr-1",
    imageIdentifier: "img-a",
  });
  assert.equal((await w.api("/api/envs/pr-2/register", json({ imageId: "img-b", imageVersion: "3" }))).status, 200);
  assert.equal((await w.store.getEnv("pr-2")).imageIdentifier, "img-b");
  assert.equal((await w.store.getEnv("pr-2")).imageVersion, "3");

  for (const body of [{}, { imageIdentifier: "" }, { imageIdentifier: "x".repeat(257) }, { imageIdentifier: 42 }, { imageIdentifier: "img", imageVersion: 3 }]) {
    assert.equal((await w.api("/api/envs/pr-3/register", json(body))).status, 400, JSON.stringify(body));
  }
  assert.equal((await w.store.getEnv("pr-3")), undefined);
});

test("accepts only valid DNS labels as envId and only known actions", async () => {
  const w = createWorld();
  for (const envId of ["-bad", "bad-", "UPPER", "a.b", "x".repeat(64)]) {
    assert.equal((await w.api(`/api/envs/${envId}/register`, json({ imageIdentifier: "img" }))).status, 404, envId);
  }
  assert.equal((await w.api("/api/envs/pr-1/reboot", { method: "POST" })).status, 404);
  assert.equal((await w.api("/api/envs/pr-1/register", { method: "GET" })).status, 405);
  assert.equal((await w.api("/api/unknown")).status, 404);
});

test("returns 401 when X-CI-Secret is missing or invalid, before revealing which paths exist", async () => {
  const w = createWorld();
  assert.equal((await w.request("/api/envs/pr-1/status")).status, 401);
  assert.equal((await w.request("/api/envs", { headers: { "X-CI-Secret": "wrong" } })).status, 401);
  assert.equal((await w.request("/api/unknown")).status, 401);
  assert.equal((await w.request("/healthz")).status, 200);
});

test("status: reports registration, MicroVM and pending cleanup", async (t) => {
  const w = createWorld();
  t.mock.method(console, "error", () => {});
  assert.deepEqual(await (await w.api("/api/envs/pr-1/status")).json(), { envId: "pr-1", registered: false, booting: false });

  await w.api("/api/envs/pr-1/register", json({ imageIdentifier: "img-a" }));
  const status = await (await w.api("/api/envs/pr-1/status")).json();
  assert.equal(status.registered, true);
  assert.equal(status.imageIdentifier, "img-a");
  assert.ok(Date.parse(status.zombieAt) > Date.now());
});

test("destroy: terminates the MicroVM, deletes the image and is idempotent", async () => {
  const w = createWorld();
  await w.api("/api/envs/pr-1/register", json({ imageIdentifier: "img-a" }));
  await w.environments.serve("pr-1", { browserNavigation: false, retryable: true }, async () => ({ status: 200, discard() {} }));

  const res = await w.api("/api/envs/pr-1/destroy", { method: "DELETE" });
  assert.deepEqual([res.status, await res.json()], [200, { ok: true, envId: "pr-1" }]);
  assert.deepEqual(w.aws.terminated, ["mvm-1"]);
  assert.ok(w.aws.calls.some(([k, id]) => k === "deleteImage" && id === "img-a"));
  assert.equal((await w.store.getEnv("pr-1")), undefined);

  assert.equal((await w.api("/api/envs/pr-1/destroy", { method: "DELETE" })).status, 200);
});

test("destroy: returns 502 with the leftovers when cleanup is incomplete", async (t) => {
  const w = createWorld();
  t.mock.method(console, "error", () => {});
  await w.api("/api/envs/pr-1/register", json({ imageIdentifier: "img-a" }));
  w.aws.deleteImageError = new Error("ThrottlingException secret-detail");

  const res = await w.api("/api/envs/pr-1/destroy", { method: "DELETE" });
  const body = await res.json();
  assert.equal(res.status, 502);
  assert.equal(body.ok, false);
  assert.deepEqual(body.cleanupPending, { microvmIds: [], imageIdentifiers: ["img-a"] });
  assert.doesNotMatch(JSON.stringify(body), /secret-detail/);
});

test("register: returns 409 when the image is deleted by an in-flight cleanup", async (t) => {
  const w = createWorld();
  t.mock.method(console, "error", () => {});
  await w.store.enqueueCleanup("pr-1", "image", "img-a", Date.now());
  let release;
  w.aws.deleteImageGate = new Promise((r) => (release = r));

  const sweep = w.environments.sweep();
  await new Promise((r) => setTimeout(r, 0));
  const register = w.api("/api/envs/pr-1/register", json({ imageIdentifier: "img-a" }));
  await new Promise((r) => setTimeout(r, 0));
  release();
  await sweep;

  const res = await register;
  assert.equal(res.status, 409);
  assert.match((await res.json()).error, /deleted by a pending cleanup/);
});

test("list: returns registered envs with their state and excludes destroying ones", async (t) => {
  const w = createWorld();
  t.mock.method(console, "error", () => {});
  await w.api("/api/envs/pr-1/register", json({ imageIdentifier: "img-1" }));
  await new Promise((r) => setTimeout(r, 5));
  await w.api("/api/envs/pr-2/register", json({ imageIdentifier: "img-2", imageVersion: "7" }));
  await w.api("/api/envs/pr-3/register", json({ imageIdentifier: "img-3" }));
  await w.environments.serve("pr-1", { browserNavigation: false, retryable: true }, async () => ({ status: 200, discard() {} }));
  w.aws.deleteImageError = new Error("ThrottlingException");
  await w.api("/api/envs/pr-3/destroy", { method: "DELETE" });

  const { envs } = await (await w.api("/api/envs")).json();
  assert.deepEqual(envs.map((e) => [e.envId, e.state]), [["pr-2", "idle"], ["pr-1", "running"]]);
  assert.equal(envs[0].url, "https://pr-2.preview.example.com/");
  assert.equal(envs[0].imageVersion, "7");
  assert.equal(envs[1].microvmId, "mvm-1");
  assert.ok(envs[1].expiresAt && envs[1].registeredAt && envs[1].updatedAt);
});

test("returns a generic JSON 500 on unexpected errors", async (t) => {
  const w = createWorld();
  const logged = t.mock.method(console, "error", () => {});
  w.store.registerEnv = () => {
    throw new Error("disk I/O error: secret-path");
  };
  const res = await w.api("/api/envs/pr-1/register", json({ imageIdentifier: "img-a" }));
  assert.equal(res.status, 500);
  assert.deepEqual(await res.json(), { error: "Internal Server Error" });
  assert.ok(logged.mock.calls.some((c) => String(c.arguments[1]).includes("secret-path")));
});

// --- Admin UI ---

test("Admin UI: returns 503 on a production host without Access config, allows localhost", async () => {
  assert.equal((await createWorld().request("/admin")).status, 503);
  const local = createWorld({ apiHostname: "api.localhost", previewBaseDomain: "localhost" });
  assert.equal((await local.request("/admin")).status, 200);
});

test("Admin UI: requires an Access JWT with the admin audience; the CI secret is not accepted", async () => {
  const w = createWorld({ env: { CF_ACCESS_TEAM_DOMAIN: TEAM, CF_ACCESS_AUD: AUD, CF_ACCESS_ADMIN_AUD: "admin-aud" } });
  assert.equal((await w.api("/admin")).status, 401);
  assert.equal((await w.request("/admin", { headers: { "Cf-Access-Jwt-Assertion": await sign(key) } })).status, 403);
  const token = await sign(key, { aud: ["admin-aud"] });
  const res = await w.request("/admin", { headers: { "Cf-Access-Jwt-Assertion": token } });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("Cache-Control"), "no-store");
  assert.equal(res.headers.get("X-Frame-Options"), "DENY");
});

test("Admin UI: lists environments with live status, including ones still being destroyed", async (t) => {
  const w = createWorld({ apiHostname: "api.localhost:8787", previewBaseDomain: "localhost" });
  t.mock.method(console, "error", () => {});
  await w.environments.register("pr-1", "arn:aws:lambda:ap-northeast-1:123456789012:microvm-image:pr-1");
  await w.environments.register("pr-2", "img-2");
  w.aws.deleteImageError = new Error("ThrottlingException");
  await assert.rejects(w.environments.destroy("pr-2"));

  const page = await (await w.request("/admin")).text();
  assert.match(page, /Environments \(2\)/);
  assert.match(page, /<a href="\/admin\/envs\/pr-1">pr-1<\/a>/);
  assert.match(page, /Idle/);
  assert.match(page, /<code title="arn:aws:lambda:ap-northeast-1:123456789012:microvm-image:pr-1">pr-1<\/code>/);
  assert.match(page, /href="http:\/\/pr-1\.localhost:8787\/"/);
  assert.match(page, /Destroying/);
  assert.doesNotMatch(page, /href="http:\/\/pr-2\.localhost/);
});

test("Admin UI: detail page shows pending cleanup and escapes HTML values", async (t) => {
  const w = createWorld({ apiHostname: "api.localhost", previewBaseDomain: "localhost" });
  t.mock.method(console, "error", () => {});
  await w.environments.register("pr-1", '<script>alert("x")</script>');
  await w.store.enqueueCleanup("pr-1", "microvm", "mvm-<b>old</b>", Date.now() + 60_000);

  const page = await (await w.request("/admin/envs/pr-1")).text();
  assert.match(page, /&lt;script&gt;alert\(&quot;x&quot;\)&lt;\/script&gt;/);
  assert.match(page, /mvm-&lt;b&gt;old&lt;\/b&gt;/);
  assert.doesNotMatch(page, /<script>alert/);
  assert.match(page, /retried automatically/);

  const missing = await w.request("/admin/envs/pr-404");
  assert.equal(missing.status, 303);
  assert.match(missing.headers.get("Location"), /pr-404%20is%20not%20registered/);
  assert.equal((await w.request("/admin/envs/Bad_Id")).status, 404);
});

test("Admin UI: destroy accepts the browser's https origin, rejects other origins, and redirects with a notice", async () => {
  // Behind a TLS-terminating proxy the server sees http://, while the browser sends an https:// Origin.
  const w = createWorld({ env: { CF_ACCESS_TEAM_DOMAIN: TEAM, CF_ACCESS_ADMIN_AUD: "admin-aud" } });
  const token = await sign(key, { aud: ["admin-aud"] });
  const post = (origin) =>
    w.request("/admin/envs/pr-1/destroy", {
      method: "POST",
      headers: {
        "Cf-Access-Jwt-Assertion": token,
        "Content-Type": "application/x-www-form-urlencoded",
        ...(origin ? { Origin: origin } : {}),
      },
    });

  await w.environments.register("pr-1", "img-a");
  assert.equal((await post("https://evil.example.com")).status, 403);
  assert.equal((await post("http://api.preview.example.com")).status, 403);
  assert.equal((await post("https://pr-9.preview.example.com")).status, 403);
  assert.equal((await w.environments.status("pr-1")).registered, true);

  const res = await post("https://api.preview.example.com");
  assert.equal(res.status, 303);
  assert.equal(res.headers.get("Location"), `/admin?notice=${encodeURIComponent("Destroyed pr-1")}`);
  assert.equal((await w.environments.status("pr-1")).registered, false);
  assert.ok(w.aws.calls.some(([k, id]) => k === "deleteImage" && id === "img-a"));
});

test("Admin UI: local development uses the http origin", async () => {
  const w = createWorld({ apiHostname: "api.localhost:8787", previewBaseDomain: "localhost" });
  await w.environments.register("pr-1", "img-a");
  const post = (origin) =>
    w.request("/admin/envs/pr-1/destroy", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Origin: origin },
    });
  assert.equal((await post("https://api.localhost:8787")).status, 403);
  assert.equal((await post("http://api.localhost:8787")).status, 303);
});

test("Admin UI: says whether a failed destroy will be retried automatically", async (t) => {
  const w = createWorld({ apiHostname: "api.localhost", previewBaseDomain: "localhost" });
  t.mock.method(console, "error", () => {});
  const destroy = async () =>
    (
      await w.request("/admin/envs/pr-1/destroy", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded", Origin: "http://api.localhost" },
      })
    ).headers.get("Location");

  await w.environments.register("pr-1", "img-a");
  w.aws.deleteImageError = new Error("ThrottlingException");
  assert.match(decodeURIComponent(await destroy()), /partially incomplete; remaining resources will be retried automatically/);

  await w.environments.register("pr-1", "img-a");
  w.store.destroyEnv = () => {
    throw new Error("storage unavailable");
  };
  assert.match(decodeURIComponent(await destroy()), /Automatic retry is not scheduled/);
});

test("previewUrl: uses https without port in production and http with port on localhost", () => {
  assert.equal(
    previewUrl("http://api.preview.example.com/admin", "pr-1", "preview.example.com"),
    "https://pr-1.preview.example.com/"
  );
  assert.equal(previewUrl("http://api.localhost:8787/admin", "pr-1", "localhost"), "http://pr-1.localhost:8787/");
});

test("config: requires the essential variables and applies defaults", () => {
  assert.throws(() => loadConfig({}), /AWS_REGION, API_HOSTNAME, PREVIEW_BASE_DOMAIN, CI_WEBHOOK_SECRET/);
  const config = createWorld({ env: { ZOMBIE_TTL_DAYS: "nope", AWS_EGRESS_NETWORK_CONNECTORS: " a , ,b " } }).config;
  assert.equal(config.port, 8787);
  assert.equal(config.aws.targetPort, 8080);
  assert.equal(config.zombieTtlMs, 14 * 24 * 60 * 60 * 1000);
  assert.equal(config.coldStartLoadingPage, true);
  assert.deepEqual(config.aws.egressNetworkConnectors, ["a", "b"]);
  assert.equal(config.aws.endpointUrl, undefined);
  assert.equal(config.aws.shellIngress, false);
  assert.equal(createWorld({ env: { AWS_SHELL_INGRESS: " true " } }).config.aws.shellIngress, true);
  assert.equal(createWorld({ env: { AWS_SHELL_INGRESS: "1" } }).config.aws.shellIngress, false);

  // The state is kept in the SQLite file unless a PostgreSQL URL is given.
  assert.equal(config.databasePath, "./data/hatch.db");
  assert.equal(config.databaseUrl, undefined);
  const postgres = createWorld({ env: { DATABASE_URL: " postgresql://hatch:s3cret@db.internal:5433/previews?sslmode=require " } }).config;
  assert.equal(postgres.databaseUrl, "postgresql://hatch:s3cret@db.internal:5433/previews?sslmode=require");
  assert.throws(() => createWorld({ env: { DATABASE_URL: "mysql://db.internal/previews" } }), /DATABASE_URL must be a postgres:\/\/ URL/);
  // The startup log names the database without the credentials.
  assert.equal(describeStore(config), "sqlite ./data/hatch.db");
  assert.equal(describeStore(postgres), "postgres db.internal:5433/previews");

  // Same variables as the AWS SDKs: the service-specific one wins, and a trailing slash is dropped.
  const env = (extra) => createWorld({ env: extra }).config.aws.endpointUrl;
  assert.equal(env({ AWS_ENDPOINT_URL: "https://127.0.0.1:9297/" }), "https://127.0.0.1:9297");
  assert.equal(env({ AWS_ENDPOINT_URL: "https://a.example", AWS_ENDPOINT_URL_LAMBDA: "https://b.example" }), "https://b.example");
});

// --- Metadata, Restart, Runtime Config & Logs ---

test("register: validates metadata and config, trims metadata, and exposes them via /api/envs and /status", async () => {
  const w = createWorld();

  // Invalid metadata / config cases -> 400
  for (const body of [
    { imageIdentifier: "img", metadata: "not-an-object" },
    { imageIdentifier: "img", metadata: [] },
    { imageIdentifier: "img", metadata: { unknown: "x" } },
    { imageIdentifier: "img", metadata: { title: 123 } },
    { imageIdentifier: "img", metadata: { title: "x".repeat(257) } },
    { imageIdentifier: "img", metadata: { sourceUrl: "javascript:alert(1)" } },
    { imageIdentifier: "img", metadata: { sourceUrl: "not-a-url" } },
    { imageIdentifier: "img", config: [] },
    { imageIdentifier: "img", config: { "1BAD": "x" } },
    { imageIdentifier: "img", config: { GOOD: 42 } },
    { imageIdentifier: "img", config: { NUL_BYTE: "a\u0000b" } },
    { imageIdentifier: "img", config: { BIG: "x".repeat(4097) } },
  ]) {
    assert.equal((await w.api("/api/envs/pr-bad/register", json(body))).status, 400, JSON.stringify(body));
  }

  // Valid metadata + config
  const regRes = await w.api(
    "/api/envs/pr-1/register",
    json({
      imageIdentifier: "img-a",
      metadata: {
        title: "  Add preview UI  ",
        branch: "feat/ui",
        commitSha: "0123456789abcdef",
        sourceUrl: "https://github.com/org/repo/pull/42",
        author: "alice",
        // whitespace-only value is dropped
      },
      config: { FEATURE_X: "on", API_URL: "https://api.example" },
    })
  );
  assert.equal(regRes.status, 200);

  const status = await (await w.api("/api/envs/pr-1/status")).json();
  assert.deepEqual(status.metadata, {
    title: "Add preview UI",
    branch: "feat/ui",
    commitSha: "0123456789abcdef",
    sourceUrl: "https://github.com/org/repo/pull/42",
    author: "alice",
  });
  assert.deepEqual(status.configKeys, ["API_URL", "FEATURE_X"]);

  const { envs } = await (await w.api("/api/envs")).json();
  assert.deepEqual(envs[0].metadata, status.metadata);
  assert.deepEqual(envs[0].configKeys, ["API_URL", "FEATURE_X"]);

  // Whitespace-only metadata collapses to undefined
  await w.api("/api/envs/pr-2/register", json({ imageIdentifier: "img-b", metadata: { title: "   " } }));
  assert.equal((await w.store.getEnv("pr-2")).metadata, undefined);
});

test("restart: returns 404 when unregistered and terminates running MicroVM when registered", async () => {
  const w = createWorld();
  assert.equal((await w.api("/api/envs/pr-404/restart", { method: "POST" })).status, 404);

  await w.api("/api/envs/pr-1/register", json({ imageIdentifier: "img-a" }));
  await w.environments.serve("pr-1", { browserNavigation: false, retryable: true }, async () => ({
    status: 200,
    discard() {},
  }));
  assert.equal((await w.store.getEnv("pr-1")).microvmId, "mvm-1");

  const res = await w.api("/api/envs/pr-1/restart", { method: "POST" });
  assert.deepEqual([res.status, await res.json()], [200, { ok: true, envId: "pr-1" }]);
  assert.deepEqual(w.aws.terminated, ["mvm-1"]);
  assert.equal((await w.store.getEnv("pr-1")).imageIdentifier, "img-a");
  assert.equal((await w.store.getEnv("pr-1")).microvmId, undefined);
});

test("config API: GET and PATCH validate, merge, unset, enforce limits, and terminate active MicroVM", async () => {
  const w = createWorld();
  assert.equal((await w.api("/api/envs/pr-404/config")).status, 404);
  assert.equal(
    (await w.api("/api/envs/pr-404/config", { ...json({ vars: { A: "1" } }), method: "PATCH" })).status,
    404
  );
  assert.equal((await w.api("/api/envs/pr-1/config", json({ vars: { A: "1" } }))).status, 405);

  // A key cannot be registered as both kinds.
  assert.equal(
    (await w.api("/api/envs/pr-1/register", json({ imageIdentifier: "img-a", config: { A: "1" }, secrets: { A: "2" } }))).status,
    400
  );
  await w.api("/api/envs/pr-1/register", json({ imageIdentifier: "img-a", config: { A: "1" }, secrets: { TOKEN: "s3cr3t" } }));
  // Readable vars come back with their values, secrets by name only.
  const initial = await (await w.api("/api/envs/pr-1/config")).text();
  assert.deepEqual(JSON.parse(initial), { envId: "pr-1", vars: { A: "1" }, secrets: ["TOKEN"] });
  assert.doesNotMatch(initial, /s3cr3t/);

  await w.environments.serve("pr-1", { browserNavigation: false, retryable: true }, async () => ({
    status: 200,
    discard() {},
  }));

  const patchRes = await w.api("/api/envs/pr-1/config", {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ vars: { A: null, B: "2" }, secrets: { TOKEN: "n3w", API_KEY: "k3y" } }),
  });
  const patchText = await patchRes.text();
  assert.deepEqual(
    [patchRes.status, JSON.parse(patchText)],
    [200, { ok: true, envId: "pr-1", vars: { B: "2" }, secrets: ["API_KEY", "TOKEN"] }]
  );
  assert.doesNotMatch(patchText, /n3w|k3y/);
  assert.deepEqual(w.aws.terminated, ["mvm-1"]);

  // Setting a key through the other field changes its kind; null removes it from either.
  const moved = await w.api("/api/envs/pr-1/config", {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ vars: { API_KEY: "now-readable" }, secrets: { B: "now-secret", TOKEN: null } }),
  });
  assert.deepEqual(await moved.json(), { ok: true, envId: "pr-1", vars: { API_KEY: "now-readable" }, secrets: ["B"] });
  assert.deepEqual((await w.store.getEnv("pr-1")).configVars, { API_KEY: "now-readable", B: "now-secret" });

  // Validation errors
  for (const body of [
    {},
    { vars: "bad" },
    { secrets: "bad" },
    { vars: { DUP: "1" }, secrets: { DUP: "2" } },
    { vars: { "bad-key": "1" } },
    { vars: { OK: 123 } },
    { vars: { NUL_BYTE: "a\u0000b" } },
    { vars: { TOO_LONG: "x".repeat(4097) } },
    { vars: { BIG: "x".repeat(4096) } },
    { vars: Object.fromEntries(Array.from({ length: 51 }, (_, i) => [`K_${i}`, "1"])) },
  ]) {
    const res = await w.api("/api/envs/pr-1/config", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    assert.equal(res.status, 400, JSON.stringify(body).slice(0, 80));
  }
  assert.deepEqual(await (await w.api("/api/envs/pr-1/config")).json(), {
    envId: "pr-1",
    vars: { API_KEY: "now-readable" },
    secrets: ["B"],
  });
});

test("destroy notify query param and Admin UI destroy trigger teardown webhooks appropriately", async () => {
  const delivered = [];
  const webhook = {
    async sendDestroyWebhook(payloadJson) {
      delivered.push(JSON.parse(payloadJson));
    },
  };
  const w = createWorld({ apiHostname: "api.localhost", previewBaseDomain: "localhost", webhook });

  await w.api("/api/envs/pr-1/register", json({ imageIdentifier: "img-1" }));
  assert.equal((await w.api("/api/envs/pr-1/destroy?notify=maybe", { method: "DELETE" })).status, 400);
  assert.equal((await w.api("/api/envs/pr-1/destroy?notify=false", { method: "DELETE" })).status, 200);
  assert.equal(delivered.length, 0);

  await w.api("/api/envs/pr-2/register", json({ imageIdentifier: "img-2" }));
  assert.equal((await w.api("/api/envs/pr-2/destroy?notify=true", { method: "DELETE" })).status, 200);
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0].envId, "pr-2");
  assert.equal(delivered[0].reason, "api");

  await w.api("/api/envs/pr-3/register", json({ imageIdentifier: "img-3", metadata: { branch: "feat/3" } }));
  const adminRes = await w.request("/admin/envs/pr-3/destroy", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Origin: "http://api.localhost" },
  });
  assert.equal(adminRes.status, 303);
  assert.equal(delivered.length, 2);
  assert.equal(delivered[1].envId, "pr-3");
  assert.equal(delivered[1].reason, "admin");
  assert.deepEqual(delivered[1].metadata, { branch: "feat/3" });
});

test("Admin UI: renders metadata, CloudWatch link, Restart button, and Config Vars with CSRF protection", async () => {
  const w = createWorld({
    apiHostname: "api.localhost",
    previewBaseDomain: "localhost",
    env: { ADMIN_LOGS_ENABLED: "true" },
    logs: { async fetchRecentLogs() { return []; } },
  });

  await w.environments.register("pr-1", "arn:aws:lambda:ap-northeast-1:123456789012:microvm-image:app-pr-1", "5", {
    metadata: {
      title: "Fix <script>xss</script>",
      branch: "feat/admin-ui",
      commitSha: "deadbeef1234",
      sourceUrl: "https://github.com/org/repo/pull/9",
      author: "alice",
    },
    configVars: { LOG_LEVEL: "debug-level" },
    secretVars: { SECRET_KEY: "super-secret" },
  });

  await w.environments.serve("pr-1", { browserNavigation: false, retryable: true }, async () => ({
    status: 200,
    discard() {},
  }));

  // Even if metadata_json in DB were tampered with a javascript: URL, safeHttpUrl omits it from <a href>.
  await w.store.registerEnv({
    envId: "pr-xss-url",
    imageIdentifier: "img-xss",
    generation: "g1",
    zombieAt: Date.now() + 60_000,
    now: Date.now(),
    cleanupRetryAt: Date.now() + 60_000,
    metadata: { branch: "feat/safe", sourceUrl: "javascript:alert(1)" },
  });
  const xssDetail = await (await w.request("/admin/envs/pr-xss-url")).text();
  assert.doesNotMatch(xssDetail, /javascript:/);

  const listHtml = await (await w.request("/admin")).text();
  assert.match(listHtml, /Branch \/ Commit/);
  assert.match(listHtml, /feat\/admin-ui @ deadbee/);
  assert.match(listHtml, /https:\/\/github\.com\/org\/repo\/pull\/9/);

  const detailHtml = await (await w.request("/admin/envs/pr-1")).text();
  assert.match(detailHtml, /Fix &lt;script&gt;xss&lt;\/script&gt;/);
  assert.doesNotMatch(detailHtml, /<script>xss/);
  assert.match(detailHtml, /CloudWatch Console/);
  assert.match(detailHtml, /\$252Faws\$252Flambda-microvms\$252Fapp-pr-1\$3FlogStreamNameFilter\$3Dmvm-1/);
  assert.match(detailHtml, /\/admin\/envs\/pr-1\/logs/);
  assert.match(detailHtml, /Restart MicroVM/);
  // A readable var is shown with its value; a secret is listed without it.
  assert.match(detailHtml, /LOG_LEVEL/);
  assert.match(detailHtml, /debug-level/);
  assert.match(detailHtml, /SECRET_KEY/);
  assert.doesNotMatch(detailHtml, /super-secret/);

  // CSRF rejects wrong origin on restart and config
  assert.equal(
    (
      await w.request("/admin/envs/pr-1/restart", {
        method: "POST",
        headers: { Origin: "http://evil.localhost" },
      })
    ).status,
    403
  );
  assert.equal(
    (
      await w.request("/admin/envs/pr-1/config", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded", Origin: "http://evil.localhost" },
        body: "key=FOO&value=bar",
      })
    ).status,
    403
  );

  // Restart with valid origin terminates VM
  const restartRes = await w.request("/admin/envs/pr-1/restart", {
    method: "POST",
    headers: { Origin: "http://api.localhost" },
  });
  assert.equal(restartRes.status, 303);
  assert.equal(restartRes.headers.get("Location"), "/admin/envs/pr-1?notice=Restarted%20pr-1");
  assert.deepEqual(w.aws.terminated, ["mvm-1"]);

  // Set & unset config var via Admin UI
  const setRes = await w.request("/admin/envs/pr-1/config", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Origin: "http://api.localhost" },
    body: "key=FEATURE_FLAG&value=enabled",
  });
  assert.equal(setRes.status, 303);
  // With the "Sensitive" box ticked the value is stored as a secret.
  await w.request("/admin/envs/pr-1/config", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Origin: "http://api.localhost" },
    body: "key=API_TOKEN&value=t0ken&sensitive=1",
  });
  assert.deepEqual(await w.environments.getConfig("pr-1"), {
    vars: { FEATURE_FLAG: "enabled", LOG_LEVEL: "debug-level" },
    secrets: ["API_TOKEN", "SECRET_KEY"],
  });
  assert.doesNotMatch(await (await w.request("/admin/envs/pr-1")).text(), /t0ken|super-secret/);

  const unsetRes = await w.request("/admin/envs/pr-1/config", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Origin: "http://api.localhost" },
    body: "unset=SECRET_KEY",
  });
  assert.equal(unsetRes.status, 303);
  assert.deepEqual(await w.environments.getConfig("pr-1"), {
    vars: { FEATURE_FLAG: "enabled", LOG_LEVEL: "debug-level" },
    secrets: ["API_TOKEN"],
  });
});

test("Admin UI: /logs viewer respects ADMIN_LOGS_ENABLED, escapes output, and hides AWS errors", async (t) => {
  t.mock.method(console, "error", () => {});

  const disabled = createWorld({ apiHostname: "api.localhost", previewBaseDomain: "localhost" });
  await disabled.environments.register("pr-1", "img-1");
  assert.equal((await disabled.request("/admin/envs/pr-1/logs")).status, 404);

  let mode = "ok";
  const calls = [];
  const enabled = createWorld({
    apiHostname: "api.localhost",
    previewBaseDomain: "localhost",
    env: { ADMIN_LOGS_ENABLED: "true", AWS_LOG_GROUP_PREFIX: "/custom/prefix" },
    logs: {
      async fetchRecentLogs(params) {
        calls.push(params);
        if (mode === "error") throw new Error("AccessDeniedException: internal-role-arn-secret");
        return [{ timestamp: 1700000000000, message: "hello <img src=x onerror=alert(1)>", logStreamName: "mvm-1/out" }];
      },
    },
  });

  await enabled.environments.register("pr-1", "arn:aws:lambda:ap-northeast-1:123456789012:microvm-image:svc-pr-1");
  await enabled.environments.serve("pr-1", { browserNavigation: false, retryable: true }, async () => ({
    status: 200,
    discard() {},
  }));

  const allRes = await enabled.request("/admin/envs/pr-1/logs");
  assert.equal(allRes.status, 200);
  const allHtml = await allRes.text();
  assert.deepEqual(calls[0], { logGroup: "/custom/prefix/svc-pr-1", microvmId: undefined, limit: 200 });
  assert.match(allHtml, /hello &lt;img src=x onerror=alert\(1\)&gt;/);
  assert.doesNotMatch(allHtml, /<img src=x/);
  assert.match(allHtml, /scope=vm/);

  const vmRes = await enabled.request("/admin/envs/pr-1/logs?scope=vm");
  assert.equal(vmRes.status, 200);
  assert.deepEqual(calls[1], { logGroup: "/custom/prefix/svc-pr-1", microvmId: "mvm-1", limit: 200 });

  mode = "error";
  const errRes = await enabled.request("/admin/envs/pr-1/logs");
  assert.equal(errRes.status, 200);
  const errHtml = await errRes.text();
  assert.match(errHtml, /Could not load logs from CloudWatch Logs\./);
  assert.doesNotMatch(errHtml, /internal-role-arn-secret/);
});
