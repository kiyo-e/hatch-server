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
function createWorld({ apiHostname = "api.preview.example.com", previewBaseDomain = "preview.example.com", env = {} } = {}) {
  const config = loadConfig({
    AWS_REGION: "ap-northeast-1",
    API_HOSTNAME: apiHostname,
    PREVIEW_BASE_DOMAIN: previewBaseDomain,
    CI_WEBHOOK_SECRET: SECRET,
    ...env,
  });
  const store = new SqliteStore(":memory:");
  const aws = createFakeAws();
  const environments = new Environments(store, aws, { ...ENV_OPTIONS, terminationPollIntervalMs: 1 });
  const app = createApiApp({ config, environments, access: new AccessVerifier(config.access) });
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
