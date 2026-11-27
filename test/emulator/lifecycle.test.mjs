import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { AccessVerifier } from "../../src/access.ts";
import { loadConfig } from "../../src/config.ts";
import { CLEANUP_RETRY_DELAY_MS, Environments } from "../../src/environments.ts";
import { AwsMicroVmClient } from "../../src/microvm.ts";
import { createServer, shutdownServer } from "../../src/server.ts";
import { openStore } from "../../src/store.ts";
import { TEST_DATABASE_URL, createPostgresSchema } from "../helpers/stores.mjs";
import {
  ENDPOINT,
  buildGuestImage,
  expireShortLivedTokens,
  getImage,
  getMicrovm,
  issueToken,
  listMicrovmIds,
  microvmEndpoint,
  microvmState,
  requestShellToken,
  suspendBehindHatch,
  terminateBehindHatch,
  waitForState,
} from "./aws.mjs";

// The real server, the real AWS client and the real credential chain against AWS Emulator's
// Lambda MicroVMs API. Nothing between hatch and "AWS" is faked: the emulator checks the SigV4
// signature, builds the image, runs the guest program and enforces X-aws-proxy-auth on the
// MicroVM's own HTTPS endpoint.
//
// Run with `npm run test:emulator` while an emulator is running (see README, "Testing against
// AWS Emulator"). The tests in this file build on each other and run in order.
//
// The state is kept in SQLite, or in PostgreSQL when TEST_DATABASE_URL is set.

if (!ENDPOINT) {
  throw new Error("AWS_ENDPOINT_URL is not set. Start AWS Emulator and point the environment at it first.");
}

const API = "api.preview.example.com";
const CI = { "X-CI-Secret": "emulator-test", "Content-Type": "application/json" };
const run = `hatch-${Date.now().toString(36)}`;

/** A complete hatch server on its own port and its own database, configured like `main.ts` does plus `env`. */
async function createHatch(env = {}) {
  const schema = TEST_DATABASE_URL ? await createPostgresSchema() : null;
  const config = loadConfig({
    ...process.env,
    API_HOSTNAME: API,
    PREVIEW_BASE_DOMAIN: "preview.example.com",
    CI_WEBHOOK_SECRET: "emulator-test",
    DATABASE_PATH: ":memory:",
    DATABASE_URL: schema?.url,
    ...env,
  });
  const store = await openStore(config);
  const environments = new Environments(store, new AwsMicroVmClient(config.aws), {
    targetPort: config.aws.targetPort,
    coldStartLoadingPage: true,
    zombieTtlMs: config.zombieTtlMs,
    shellIngress: config.aws.shellIngress,
    terminationPollIntervalMs: 250,
    bootPollIntervalMs: 100,
  });
  const server = createServer({ config, environments, access: new AccessVerifier(config.access) });

  /** One request to this hatch server with an explicit Host header. */
  function request(host, path, { method = "GET", headers = {}, body } = {}) {
    return new Promise((resolve, reject) => {
      const options = { host: "127.0.0.1", port: server.address().port, method, path, agent: false, headers: { Host: host, ...headers } };
      const req = http.request(options, (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString();
          let json;
          try {
            json = JSON.parse(text);
          } catch {}
          resolve({ status: res.statusCode, headers: res.headers, text, json });
        });
      });
      req.on("error", reject);
      req.end(body);
    });
  }
  const api = (method, path, body) => request(API, path, { method, headers: CI, body: body && JSON.stringify(body) });

  return {
    environments,
    request,
    api,
    preview: (envId, path, options) =>
      request(`${envId}.preview.example.com`, path, { headers: { Accept: "application/json" }, ...options }),
    hatchStatus: async (envId) => (await api("GET", `/api/envs/${envId}/status`)).json,
    listen: () => new Promise((resolve) => server.listen(0, "127.0.0.1", resolve)),
    async close() {
      await environments.settled();
      await shutdownServer(server, 0);
      await store.close();
      await schema?.drop();
    },
  };
}

const hatch = await createHatch();
const { environments, request, api, preview, hatchStatus } = hatch;
let imageArn;

test.before(async () => {
  imageArn = await buildGuestImage(run);
  await hatch.listen();
});
test.after(() => hatch.close());

test("register, then the first request boots a MicroVM and reaches the guest", async () => {
  assert.equal((await preview("pr-1", "/")).status, 404);
  assert.equal((await api("POST", "/api/envs/pr-1/register", { imageIdentifier: imageArn })).status, 200);
  assert.deepEqual(await listMicrovmIds(), []);

  // RunMicrovm answers PENDING; hatch has to wait until the MicroVM is RUNNING before it relays.
  const first = await preview("pr-1", "/hello?a=1&b=%20x", { headers: { Accept: "application/json", "X-aws-proxy-auth": "forged-by-client" } });
  assert.equal(first.status, 200, first.text);
  assert.equal(first.headers["x-guest"], "hatch-emulator-test");
  assert.equal(first.json.url, "/hello?a=1&b=%20x");
  assert.equal(first.json.hits, 1);
  assert.equal(first.json.headers["x-forwarded-host"], "pr-1.preview.example.com");
  assert.equal(first.json.headers["x-forwarded-proto"], "https");
  assert.equal(first.json.headers["x-aws-proxy-port"] ?? "8080", "8080");
  assert.notEqual(first.json.headers["x-aws-proxy-auth"], "forged-by-client");

  const status = await hatchStatus("pr-1");
  assert.match(status.microvmId, /^mvm-/);
  assert.equal(await microvmState(status.microvmId), "RUNNING");
  assert.deepEqual(await listMicrovmIds(), [status.microvmId]);

  // The same MicroVM (and the same guest process) serves the next request.
  const second = await preview("pr-1", "/again");
  assert.equal(second.json.hits, 2);
  assert.deepEqual(await listMicrovmIds(), [status.microvmId]);
});

test("request bodies and the guest's own status codes pass through", async () => {
  const posted = await preview("pr-1", "/submit", {
    method: "POST",
    headers: { Accept: "application/json", "Content-Type": "text/plain" },
    body: "hello from the client",
  });
  assert.equal(posted.status, 200, posted.text);
  assert.equal(posted.json.method, "POST");
  assert.equal(posted.json.body, "hello from the client");

  // A 404 from the application is not mistaken for a missing MicroVM.
  const before = (await hatchStatus("pr-1")).microvmId;
  const missing = await preview("pr-1", "/missing");
  assert.equal(missing.status, 404);
  assert.equal(missing.json.url, "/missing");
  assert.equal((await hatchStatus("pr-1")).microvmId, before);
});

test("a token the MicroVM no longer accepts is re-issued and the request retried", async () => {
  const microvmId = (await hatchStatus("pr-1")).microvmId;
  const endpoint = await microvmEndpoint(microvmId);
  const direct = (token) => fetch(`${endpoint}/direct`, { headers: { "X-aws-proxy-auth": token } }).then((res) => res.status);

  // A token of the same lifetime as hatch's, issued after it, is a witness for what happens to hatch's.
  const witness = await issueToken(microvmId, 15);
  assert.equal(await direct(witness), 200);
  const hitsBefore = (await preview("pr-1", "/before-expiry")).json.hits;

  await expireShortLivedTokens(microvmId);
  assert.equal(await direct(witness), 403);

  // hatch's cached token is rejected the same way; the client only sees the retried request succeed.
  const after = await preview("pr-1", "/after-expiry");
  assert.equal(after.status, 200, after.text);
  assert.equal(after.json.url, "/after-expiry");
  assert.equal(after.json.hits, hitsBefore + 1);
  assert.equal((await hatchStatus("pr-1")).microvmId, microvmId);
});

test("a suspended MicroVM resumes on the next request, keeping its state", async () => {
  const microvmId = (await hatchStatus("pr-1")).microvmId;
  const hitsBefore = (await preview("pr-1", "/before-suspend")).json.hits;

  // What AWS does on its own after five idle minutes (hatch starts MicroVMs with auto-resume on).
  await suspendBehindHatch(microvmId);

  // A returning reviewer's page load goes straight to the app: no cold-start page, no new MicroVM,
  // and the guest process still has what it held in memory.
  const resumed = await request("pr-1.preview.example.com", "/after-suspend", {
    headers: { Accept: "text/html", "Sec-Fetch-Mode": "navigate" },
  });
  assert.equal(resumed.status, 200, resumed.text);
  assert.equal(resumed.json.url, "/after-suspend");
  assert.equal(resumed.json.hits, hitsBefore + 1);
  assert.equal(await microvmState(microvmId), "RUNNING");
  assert.equal((await hatchStatus("pr-1")).microvmId, microvmId);
});

test("a browser navigation gets the cold-start page while a second environment boots", async () => {
  await api("POST", "/api/envs/pr-2/register", { imageIdentifier: imageArn });
  const browser = { Accept: "text/html", "Sec-Fetch-Mode": "navigate" };

  const cold = await request("pr-2.preview.example.com", "/", { headers: browser });
  assert.equal(cold.status, 503);
  assert.match(cold.text, /Starting preview environment/);
  await environments.settled();

  const warm = await request("pr-2.preview.example.com", "/dashboard", { headers: browser });
  assert.equal(warm.status, 200, warm.text);
  assert.equal(warm.json.url, "/dashboard");

  const listed = (await api("GET", "/api/envs")).json.envs.map((env) => [env.envId, env.state]).sort();
  assert.deepEqual(listed, [["pr-1", "running"], ["pr-2", "running"]]);
});

test("a MicroVM that was suspended long enough for its token to expire still resumes", async () => {
  const microvmId = (await hatchStatus("pr-2")).microvmId;
  const hitsBefore = (await preview("pr-2", "/before-long-idle")).json.hits;

  // Tokens live 15 minutes and MicroVMs suspend after 5, so coming back after a break means both.
  await suspendBehindHatch(microvmId);
  await expireShortLivedTokens(microvmId);
  assert.equal(await microvmState(microvmId), "SUSPENDED");

  // hatch has to get a new token for a MicroVM that is still suspended, then retry.
  // (pr-2, because hatch deliberately forces at most one token refresh per MicroVM every 30 seconds
  // and pr-1 used its one a moment ago.)
  const resumed = await preview("pr-2", "/after-long-idle");
  assert.equal(resumed.status, 200, resumed.text);
  assert.equal(resumed.json.hits, hitsBefore + 1);
  assert.equal(await microvmState(microvmId), "RUNNING");
  assert.equal((await hatchStatus("pr-2")).microvmId, microvmId);
});

test("a MicroVM terminated behind hatch's back is replaced on the next request", async () => {
  const dead = (await hatchStatus("pr-2")).microvmId;
  await terminateBehindHatch(dead);

  const recovered = await preview("pr-2", "/after-termination");
  assert.equal(recovered.status, 200, recovered.text);
  assert.equal(recovered.json.hits, 1);

  const replacement = (await hatchStatus("pr-2")).microvmId;
  assert.notEqual(replacement, dead);
  assert.equal(await microvmState(replacement), "RUNNING");
});

test("registering again terminates the old MicroVM and the next request boots a new one", async () => {
  const old = (await hatchStatus("pr-1")).microvmId;
  assert.equal((await api("POST", "/api/envs/pr-1/register", { imageIdentifier: imageArn })).status, 200);
  await waitForState(old, ["TERMINATING", "TERMINATED", "NOT_FOUND"]);
  assert.equal((await hatchStatus("pr-1")).microvmId, undefined);

  const fresh = await preview("pr-1", "/new-version");
  assert.equal(fresh.status, 200, fresh.text);
  assert.equal(fresh.json.hits, 1);
  assert.notEqual((await hatchStatus("pr-1")).microvmId, old);
});

test("with AWS_SHELL_INGRESS on, new MicroVMs accept shell connections next to HTTP", async (t) => {
  const connectors = async (microvmId) =>
    (await getMicrovm(microvmId)).ingressNetworkConnectors.map((arn) => arn.split(":").at(-1)).sort();

  // Without the setting hatch names no ingress connector: AWS attaches HTTP alone and refuses a shell.
  const plain = (await hatchStatus("pr-2")).microvmId;
  assert.deepEqual(await connectors(plain), ["HTTP_INGRESS"]);
  const refused = await requestShellToken(plain);
  assert.equal(refused.status, 400, JSON.stringify(refused.body));
  assert.match(JSON.stringify(refused.body), /SHELL_INGRESS/);

  // A second hatch server with the setting on, and an image of its own.
  const shellHatch = await createHatch({ AWS_SHELL_INGRESS: "true" });
  await shellHatch.listen();
  t.after(() => shellHatch.close());
  const shellImage = await buildGuestImage(`${run}-shell`);
  assert.equal((await shellHatch.api("POST", "/api/envs/pr-3/register", { imageIdentifier: shellImage })).status, 200);

  // The preview is still reached over HTTP.
  const served = await shellHatch.preview("pr-3", "/with-shell");
  assert.equal(served.status, 200, served.text);
  assert.equal(served.json.url, "/with-shell");

  const microvmId = (await shellHatch.hatchStatus("pr-3")).microvmId;
  assert.deepEqual(await connectors(microvmId), ["HTTP_INGRESS", "SHELL_INGRESS"]);
  const granted = await requestShellToken(microvmId);
  assert.equal(granted.status, 200, JSON.stringify(granted.body));
  const tokenValues = Object.values(granted.body.authToken);
  assert.ok(tokenValues.length > 0 && tokenValues.every((value) => value.length > 0), JSON.stringify(granted.body));

  // Suspending and resuming keeps both: the connectors are fixed when the MicroVM starts.
  await suspendBehindHatch(microvmId);
  assert.equal((await shellHatch.preview("pr-3", "/after-suspend")).json.hits, 2);
  assert.deepEqual(await connectors(microvmId), ["HTTP_INGRESS", "SHELL_INGRESS"]);

  assert.equal((await shellHatch.api("DELETE", "/api/envs/pr-3/destroy")).status, 200);
});

test("destroy terminates the MicroVM and deletes the image; what AWS refuses is retried", async (t) => {
  t.mock.method(console, "error", () => {});
  const [vm1, vm2] = [(await hatchStatus("pr-1")).microvmId, (await hatchStatus("pr-2")).microvmId];

  // pr-2 still runs a MicroVM from the shared image, so AWS refuses to delete it for pr-1.
  const first = await api("DELETE", "/api/envs/pr-1/destroy");
  assert.equal(first.status, 502, first.text);
  assert.deepEqual(first.json.cleanupPending, { microvmIds: [], imageIdentifiers: [imageArn] });
  assert.ok(["TERMINATED", "NOT_FOUND"].includes(await microvmState(vm1)));
  assert.equal((await getImage(imageArn)).state, "CREATED");
  assert.equal((await preview("pr-1", "/")).status, 404);
  assert.equal((await preview("pr-2", "/still-up")).status, 200);

  // With the last MicroVM gone the image can be deleted.
  const second = await api("DELETE", "/api/envs/pr-2/destroy");
  assert.equal(second.status, 200, second.text);
  assert.ok(["TERMINATED", "NOT_FOUND"].includes(await microvmState(vm2)));
  assert.ok(["DELETING", "DELETED", "NOT_FOUND"].includes((await getImage(imageArn)).state));

  // The periodic sweep retries pr-1's leftover, finds the image gone, and forgets the environment.
  await environments.sweep(Date.now() + CLEANUP_RETRY_DELAY_MS + 1);
  assert.deepEqual(await hatchStatus("pr-1"), { envId: "pr-1", registered: false, booting: false });
  assert.deepEqual((await api("GET", "/api/envs")).json.envs, []);
});
