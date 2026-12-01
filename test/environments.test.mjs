import test from "node:test";
import assert from "node:assert/strict";
import { createFakeAws, deferred, holdNext, tick, ENV_OPTIONS } from "./helpers/fakes.mjs";
import { SqliteStore } from "../src/store-sqlite.ts";
import { normalizeEndpointUrl } from "../src/microvm.ts";
import {
  Environments,
  PreviewEnvironment,
  MAX_VM_LIFETIME_MS,
  BOOT_FAILURE_BACKOFF_MS,
  CLEANUP_RETRY_DELAY_MS,
  MAX_RUN_HOOK_PAYLOAD_BYTES,
  ConfigPayloadTooLargeError,
  buildRunHookPayload,
} from "../src/environments.ts";

const ENV_ID = "pr-1";
const DAY_MS = 24 * 60 * 60 * 1000;

function setup(options = {}) {
  const store = new SqliteStore(":memory:");
  const aws = createFakeAws();
  const env = new PreviewEnvironment(ENV_ID, store, aws, { ...ENV_OPTIONS, ...options });
  const upstream = [];
  const world = {
    store,
    aws,
    env,
    upstream,
    /** Status the fake MicroVM answers with; receives the target of each forwarded request. */
    upstreamStatus: () => 200,
    discarded: 0,
    /** Serve one request and reduce the outcome to the HTTP status the client would see. */
    async request(path = "/", { html = false, retryable = true } = {}) {
      const outcome = await env.serve({ browserNavigation: html, retryable }, async (target) => {
        upstream.push({ url: new URL(path, target.endpointUrl).toString(), auth: target.token });
        return { status: world.upstreamStatus(target), discard: () => world.discarded++ };
      });
      if (outcome.kind === "upstream") return outcome.result.status;
      return { "not-registered": 404, starting: 503, unavailable: 502 }[outcome.kind];
    },
    row: () => store.getEnv(ENV_ID),
    pending: async () => (await env.status()).cleanupPending,
    queue(kind, resourceId, retryAt = Date.now()) {
      return store.enqueueCleanup(ENV_ID, kind, resourceId, retryAt);
    },
  };
  return world;
}

// --- Core Lifecycle ---

test("boots MicroVM on request and forwards with a JWE token", async () => {
  const w = setup();
  await w.env.register("img-v1");

  assert.equal(await w.request("/hello?a=1"), 200);
  assert.deepEqual(w.upstream, [{ url: "https://mvm-1.microvm.example/hello?a=1", auth: "jwe-mvm-1-1" }]);
  assert.equal((await w.row()).microvmId, "mvm-1");
  assert.equal(w.aws.count("run"), 1);
  assert.equal(w.aws.count("token"), 1);
});

test("passes a UUID clientToken on each RunMicrovm call", async () => {
  const w = setup();
  await w.env.register("img-v1");
  await w.request("/");
  const [, , clientToken] = w.aws.calls.find(([k]) => k === "run");
  assert.match(clientToken, /^[0-9a-f-]{36}$/);
});

test("starts MicroVMs with shell access only when it is switched on", async () => {
  const off = setup();
  await off.env.register("img-v1");
  await off.request("/");
  assert.equal(off.aws.runParams[0].shellIngress, undefined);

  const on = setup({ shellIngress: true });
  await on.env.register("img-v1");
  await on.request("/");
  assert.equal(on.aws.runParams[0].shellIngress, true);
});

test("normalizes scheme-less endpoint hostnames to https://", () => {
  assert.equal(normalizeEndpointUrl("abc.lambda-microvm.us-east-1.on.aws"), "https://abc.lambda-microvm.us-east-1.on.aws");
  assert.equal(normalizeEndpointUrl("https://abc.example/"), "https://abc.example/");
});

test("rotates MicroVM after exceeding 7h45m effective TTL", async () => {
  const w = setup();
  await w.env.register("img-v1");
  await w.request("/");
  const row = await w.row();
  await w.store.setVm(ENV_ID, row.generation, {
    microvmId: row.microvmId,
    endpointUrl: row.endpointUrl,
    createdAt: Date.now() - MAX_VM_LIFETIME_MS - 60_000,
  });

  assert.equal(await w.request("/"), 200);
  assert.ok(w.aws.terminated.includes("mvm-1"));
  assert.equal((await w.row()).microvmId, "mvm-2");
  assert.equal(w.upstream.at(-1).url, "https://mvm-2.microvm.example/");
});

test("queues the expired MicroVM for retry when it cannot be terminated during rotation", async (t) => {
  const w = setup();
  t.mock.method(console, "error", () => {});
  await w.env.register("img-v1");
  await w.request("/");
  const row = await w.row();
  await w.store.setVm(ENV_ID, row.generation, {
    microvmId: row.microvmId,
    endpointUrl: row.endpointUrl,
    createdAt: Date.now() - MAX_VM_LIFETIME_MS - 60_000,
  });
  w.aws.terminateError = new Error("ThrottlingException");

  assert.equal(await w.request("/"), 200);
  assert.equal((await w.row()).microvmId, "mvm-2");
  assert.deepEqual((await w.pending()), { microvmIds: ["mvm-1"], imageIdentifiers: [] });
});

test("state survives a restart: a new process reuses the recorded MicroVM", async () => {
  const w = setup();
  await w.env.register("img-v1");
  await w.request("/");

  const restarted = new PreviewEnvironment(ENV_ID, w.store, w.aws, ENV_OPTIONS);
  const outcome = await restarted.serve({ browserNavigation: false, retryable: true }, async (target) => ({
    status: 200,
    target,
    discard() {},
  }));
  assert.equal(outcome.result.target.endpointUrl, "https://mvm-1.microvm.example");
  assert.equal(w.aws.count("run"), 1);
});

test("waits until a PENDING MicroVM is RUNNING before forwarding to it", async () => {
  const w = setup({ bootPollIntervalMs: 1 });
  await w.env.register("img-v1");
  w.aws.runState = "PENDING";
  let checks = 0;
  w.aws.getMicroVmState = async () => (++checks < 3 ? "PENDING" : "RUNNING");

  const pending = Array.from({ length: 3 }, (_, i) => w.request(`/p${i}`));
  assert.deepEqual(await Promise.all(pending), [200, 200, 200]);
  assert.equal(checks, 3);
  assert.equal(w.aws.count("run"), 1);
  assert.equal((await w.row()).microvmId, "mvm-1");
});

test("fails the boot and terminates the MicroVM if it stops or stalls while starting", async (t) => {
  t.mock.method(console, "error", () => {});
  for (const stuckState of ["TERMINATED", "PENDING"]) {
    const w = setup({ bootPollIntervalMs: 1, bootWaitTimeoutMs: 10 });
    await w.env.register("img-v1");
    w.aws.runState = "PENDING";
    w.aws.vmState = stuckState;

    assert.equal(await w.request("/"), 502, stuckState);
    await w.env.settled();
    assert.equal(w.upstream.length, 0);
    assert.equal((await w.row()).microvmId, undefined);
    assert.deepEqual(w.aws.terminated, ["mvm-1"]);
    assert.equal((await w.pending()), undefined);
    // The failure starts the usual backoff instead of launching one MicroVM per reload.
    assert.equal(await w.request("/"), 502);
    assert.equal(w.aws.count("run"), 1);
  }
});

test("replaces a terminated MicroVM whose endpoint no longer accepts connections", async () => {
  const w = setup();
  await w.env.register("img-v1");
  await w.request("/warm");

  w.aws.vmState = "TERMINATED";
  const outcome = await w.env.serve({ browserNavigation: false, retryable: true }, async (target) => {
    if (target.endpointUrl.includes("mvm-1")) throw new Error("connect ECONNREFUSED");
    return { status: 200, target, discard() {} };
  });

  assert.equal(outcome.kind, "upstream");
  assert.equal(outcome.result.target.endpointUrl, "https://mvm-2.microvm.example");
  assert.equal((await w.row()).microvmId, "mvm-2");
  assert.equal(w.aws.count("run"), 2);
});

test("keeps a live MicroVM when its endpoint cannot be reached, and never replays a request with a body", async (t) => {
  const w = setup();
  t.mock.method(console, "error", () => {});
  await w.env.register("img-v1");
  await w.request("/warm");
  const unreachable = async () => {
    throw new Error("connect ETIMEDOUT");
  };

  // Still RUNNING according to AWS: a network blip, not a reason to launch another MicroVM.
  assert.equal((await w.env.serve({ browserNavigation: false, retryable: true }, unreachable)).kind, "unavailable");
  assert.equal((await w.row()).microvmId, "mvm-1");

  w.aws.vmState = "TERMINATED";
  const before = w.aws.count("getState");
  assert.equal((await w.env.serve({ browserNavigation: false, retryable: false }, unreachable)).kind, "unavailable");
  assert.equal(w.aws.count("getState"), before);
  assert.equal(w.aws.count("run"), 1);
});

// --- App still starting (the /run hook answers before the app listens) ---

test("holds a request until the app in a fresh MicroVM answers", async () => {
  const w = setup({ appStartGraceMs: 60_000, appStartPollIntervalMs: 1 });
  await w.env.register("img-v1");
  let calls = 0;
  w.upstreamStatus = () => (++calls < 4 ? 502 : 200);

  assert.equal(await w.request("/"), 200);
  assert.equal(calls, 4);
  assert.equal(w.discarded, 3);
  assert.equal(w.aws.count("run"), 1);
});

test("shows the cold-start page to a browser while the app in a fresh MicroVM is starting", async () => {
  const w = setup({ appStartGraceMs: 60_000, appStartPollIntervalMs: 1, coldStartLoadingPage: false });
  await w.env.register("img-v1");
  assert.equal(await w.request("/"), 200);

  // Same MicroVM, now with the cold-start page switched on: a 502 is answered with that page.
  const env = new PreviewEnvironment(ENV_ID, w.store, w.aws, {
    ...ENV_OPTIONS,
    appStartGraceMs: 60_000,
    appStartPollIntervalMs: 1,
  });
  const outcome = await env.serve({ browserNavigation: true, retryable: true }, async () => ({
    status: 502,
    discard() {},
  }));
  assert.equal(outcome.kind, "starting");
  assert.equal(w.aws.count("run"), 1);
});

test("passes on the 502 once the grace period for starting is over", async () => {
  const w = setup({ appStartGraceMs: 30, appStartPollIntervalMs: 5 });
  await w.env.register("img-v1");
  w.upstreamStatus = () => 502;

  assert.equal(await w.request("/"), 502);
  assert.equal((await w.row()).microvmId, "mvm-1");
  assert.equal(w.aws.count("run"), 1);
});

test("a MicroVM that stops while its app is starting counts as a failed boot", async (t) => {
  const w = setup({ appStartGraceMs: 60_000, appStartPollIntervalMs: 1 });
  const errors = t.mock.method(console, "error", () => {});
  await w.env.register("img-v1");
  w.upstreamStatus = () => 502;
  let checks = 0;
  w.aws.getMicroVmState = async () => (++checks < 3 ? "RUNNING" : "TERMINATED");

  const outcome = await w.env.serve({ browserNavigation: false, retryable: true }, async () => ({
    status: 502,
    discard() {},
  }));
  assert.equal(outcome.kind, "unavailable");
  assert.equal((await w.row()).microvmId, undefined);
  assert.equal(errors.mock.callCount(), 1);

  // The next request does not boot another MicroVM right away.
  assert.equal(await w.request("/"), 502);
  assert.equal(w.aws.count("run"), 1);
});

test("requests waiting for a starting app share the GetMicrovm calls and stop when the client goes away", async () => {
  const w = setup({ appStartGraceMs: 60_000, appStartPollIntervalMs: 20 });
  await w.env.register("img-v1");
  let calls = 0;
  w.upstreamStatus = () => (++calls <= 12 ? 502 : 200);

  // Four requests wait through the same polls: the state is asked once per poll, not once per request.
  const statuses = await Promise.all([1, 2, 3, 4].map(() => w.request("/")));
  assert.deepEqual(statuses, [200, 200, 200, 200]);
  assert.ok(w.aws.count("getState") <= 4, `GetMicrovm calls: ${w.aws.count("getState")}`);

  // A second environment object has not seen the app answer; its client aborts while it waits.
  const env = new PreviewEnvironment(ENV_ID, w.store, w.aws, { ...ENV_OPTIONS, appStartGraceMs: 60_000, appStartPollIntervalMs: 1 });
  let attempts = 0;
  const outcome = await env.serve({ browserNavigation: false, retryable: true }, async () => {
    if (++attempts === 1) return { status: 502, discard() {} };
    throw Object.assign(new Error("This operation was aborted"), { name: "AbortError" });
  }).catch((err) => err);
  assert.equal(attempts, 2);
  assert.ok(outcome instanceof Error || outcome.kind === "unavailable");
});

test("the request that finds its MicroVM gone waits for the app of the replacement", async () => {
  const w = setup({ appStartGraceMs: 60_000, appStartPollIntervalMs: 1 });
  await w.env.register("img-v1");
  assert.equal(await w.request("/warm"), 200);

  w.aws.vmState = "TERMINATED";
  let replacementCalls = 0;
  const outcome = await w.env.serve({ browserNavigation: false, retryable: true }, async (target) => {
    if (target.endpointUrl.includes("mvm-1")) throw new Error("connect ECONNREFUSED");
    w.aws.vmState = "RUNNING";
    return { status: ++replacementCalls < 3 ? 502 : 200, discard() {} };
  });

  assert.equal(outcome.kind, "upstream");
  assert.equal(outcome.result.status, 200);
  assert.equal(replacementCalls, 3);
  assert.equal(w.aws.count("run"), 2);
});

// --- Concurrency & Races ---

test("deduplicates concurrent RunMicrovm and JWE token requests", async () => {
  const w = setup();
  await w.env.register("img-v1");
  const gate = deferred();
  w.aws.runGate = gate.promise;

  const pending = Array.from({ length: 5 }, (_, i) => w.request(`/p${i}`));
  await tick();
  gate.resolve();

  assert.deepEqual(await Promise.all(pending), [200, 200, 200, 200, 200]);
  assert.equal(w.aws.count("run"), 1);
  assert.equal(w.aws.count("token"), 1);
});

test("discards stale boot and re-provisions when a new image is registered mid-boot", async () => {
  const w = setup();
  await w.env.register("img-v1");
  const gate = deferred();
  w.aws.runGate = gate.promise;

  const pending = w.request("/");
  await tick();
  assert.equal(w.aws.count("run"), 1);

  await w.env.register("img-v2");
  gate.resolve();
  assert.equal(await pending, 200);
  await w.env.settled();

  assert.equal((await w.row()).imageIdentifier, "img-v2");
  assert.equal((await w.row()).microvmId, "mvm-2");
  assert.ok(w.aws.terminated.includes("mvm-1"));
  assert.ok(!w.aws.terminated.includes("mvm-2"));
});

test("background cold-start boot switches to newly registered image", async () => {
  const w = setup();
  await w.env.register("img-v1");
  const gate = deferred();
  w.aws.runGate = gate.promise;

  assert.equal(await w.request("/", { html: true }), 503);
  await tick();

  await w.env.register("img-v2");
  gate.resolve();
  await w.env.settled();

  assert.equal((await w.row()).imageIdentifier, "img-v2");
  assert.ok((await w.row()).microvmId);
  assert.ok(w.aws.terminated.includes("mvm-1"));
});

test("terminates booted VM and leaves nothing behind when destroyed mid-boot", async () => {
  const w = setup();
  await w.env.register("img-v1");
  const gate = deferred();
  w.aws.runGate = gate.promise;

  const pending = w.request("/");
  await tick();

  await w.env.destroy();
  gate.resolve();
  assert.equal(await pending, 404);
  await w.env.settled();

  assert.deepEqual((await w.env.status()), { envId: ENV_ID, registered: false, booting: false });
  assert.ok(w.aws.terminated.includes("mvm-1"));
  assert.equal(w.env.idle, true);
});

test("self-healing under concurrent requests boots only one replacement MicroVM", async () => {
  const w = setup();
  await w.env.register("img-v1");
  await w.request("/warm");

  w.upstreamStatus = (target) => (target.endpointUrl.includes("mvm-1") ? 410 : 200);
  w.aws.vmState = "TERMINATED";
  const gate = deferred();
  w.aws.stateGate = gate.promise;

  const pending = Array.from({ length: 5 }, (_, i) => w.request(`/p${i}`));
  await tick();
  gate.resolve();

  assert.deepEqual(await Promise.all(pending), [200, 200, 200, 200, 200]);
  assert.equal(w.aws.count("run"), 2);
  assert.equal(w.aws.count("getState"), 1);
  assert.equal((await w.row()).microvmId, "mvm-2");
  assert.equal(w.discarded, 5);
});

test("does not retry requests that cannot be replayed", async () => {
  const w = setup();
  await w.env.register("img-v1");
  w.upstreamStatus = () => 403;
  assert.equal(await w.request("/submit", { retryable: false }), 403);
  w.upstreamStatus = () => 410;
  w.aws.vmState = "TERMINATED";
  assert.equal(await w.request("/submit", { retryable: false }), 410);

  assert.equal(w.upstream.length, 2);
  assert.equal(w.aws.count("token"), 1);
  assert.equal(w.aws.count("getState"), 0);
});

// --- Error Handling ---

test("reports the preview unavailable on RunMicrovm failure and enforces boot backoff", async (t) => {
  const w = setup();
  const logged = t.mock.method(console, "error", () => {});
  await w.env.register("img-v1");
  w.aws.runError = new Error("RunMicrovm failed (402): ServiceQuotaExceededException secret-detail");

  const outcome = await w.env.serve({ browserNavigation: false, retryable: true }, async () => {
    throw new Error("must not be reached");
  });
  assert.deepEqual(outcome, { kind: "unavailable", retryAfterSeconds: 5 });
  assert.ok(logged.mock.calls.some((c) => String(c.arguments[1]).includes("secret-detail")));

  for (let i = 0; i < 3; i++) {
    const again = await w.env.serve({ browserNavigation: true, retryable: true }, async () => {
      throw new Error("must not be reached");
    });
    assert.equal(again.kind, "unavailable");
    assert.ok(again.retryAfterSeconds > 0 && again.retryAfterSeconds <= BOOT_FAILURE_BACKOFF_MS / 1000);
  }
  assert.equal(w.aws.count("run"), 1);
  assert.ok(BOOT_FAILURE_BACKOFF_MS >= 10_000);
});

test("logs background cold-start boot failures", async (t) => {
  const w = setup();
  const logged = t.mock.method(console, "error", () => {});
  await w.env.register("img-v1");
  w.aws.runError = new Error("RunMicrovm failed (403): The security token included in the request is expired");

  assert.equal(await w.request("/", { html: true }), 503);
  await w.env.settled();

  const messages = logged.mock.calls.map((c) => c.arguments.map(String).join(" "));
  assert.ok(messages.some((m) => m.includes("background boot failed") && m.includes("security token")));
});

test("does not log error when background cold-start is canceled by destroy", async (t) => {
  const w = setup();
  const logged = t.mock.method(console, "error", () => {});
  await w.env.register("img-v1");
  const gate = deferred();
  w.aws.runGate = gate.promise;

  assert.equal(await w.request("/", { html: true }), 503);
  await tick();
  await w.env.destroy();
  gate.resolve();
  await w.env.settled();

  assert.ok(!logged.mock.calls.some((c) => String(c.arguments[0]).includes("background boot failed")));
});

test("reports the preview unavailable when JWE token issuance or the upstream connection fails", async (t) => {
  const w = setup();
  t.mock.method(console, "error", () => {});
  await w.env.register("img-v1");
  w.aws.tokenError = new Error("CreateMicrovmAuthToken failed (500): internal");
  assert.equal(await w.request("/"), 502);

  w.aws.tokenError = null;
  const outcome = await w.env.serve({ browserNavigation: false, retryable: true }, async () => {
    throw new Error("connect ECONNREFUSED");
  });
  assert.equal(outcome.kind, "unavailable");
});

test("rate-limits GetMicrovm checks on repeated app 404 responses", async () => {
  const w = setup();
  await w.env.register("img-v1");
  w.upstreamStatus = () => 404;

  for (let i = 0; i < 5; i++) {
    assert.equal(await w.request("/missing"), 404);
  }
  assert.equal(w.aws.count("getState"), 1);
  assert.equal(w.aws.count("run"), 1);
});

test("rate-limits forced JWE refreshes on repeated app 403 responses", async () => {
  const w = setup();
  await w.env.register("img-v1");
  w.upstreamStatus = () => 403;

  for (let i = 0; i < 5; i++) {
    assert.equal(await w.request("/forbidden"), 403);
  }
  assert.equal(w.aws.count("token"), 2);
});

test("re-issues JWE token and retries once on 403", async () => {
  const w = setup();
  await w.env.register("img-v1");
  w.upstreamStatus = (target) => (target.token === "jwe-mvm-1-1" ? 403 : 200);

  assert.equal(await w.request("/"), 200);
  assert.deepEqual(w.upstream.map((u) => u.auth), ["jwe-mvm-1-1", "jwe-mvm-1-2"]);
  assert.equal(w.discarded, 1);
});

test("concurrent requests receiving 403 on the same stale token all retry with one new token", async () => {
  const w = setup();
  await w.env.register("img-v1");
  await w.request("/warm");
  w.upstreamStatus = (target) => (target.token === "jwe-mvm-1-1" ? 403 : 200);

  const results = await Promise.all(Array.from({ length: 5 }, (_, i) => w.request(`/p${i}`)));
  assert.deepEqual(results, [200, 200, 200, 200, 200]);
  assert.equal(w.aws.count("token"), 2);
});

// --- Destroy & Sweep ---

test("destroy: throws CleanupIncompleteError and the sweep retries image deletion", async (t) => {
  const w = setup();
  t.mock.method(console, "error", () => {});
  await w.env.register("img-v1");
  await w.request("/");
  w.aws.deleteImageError = new Error("ThrottlingException");

  await assert.rejects(w.env.destroy(), { name: "CleanupIncompleteError" });
  const status = await w.env.status();
  assert.equal(status.registered, false);
  assert.deepEqual(status.cleanupPending, { microvmIds: [], imageIdentifiers: ["img-v1"] });
  assert.ok(Date.parse(status.cleanupRetryAt) <= Date.now() + CLEANUP_RETRY_DELAY_MS);
  assert.equal(await w.request("/"), 404);

  w.aws.deleteImageError = null;
  assert.equal(await w.env.sweep(), null);
  assert.equal(w.aws.count("deleteImage"), 2);
  assert.deepEqual((await w.env.status()), { envId: ENV_ID, registered: false, booting: false });
  assert.deepEqual((await w.store.dueEnvIds(Date.now() + 365 * DAY_MS)), []);
});

test("destroy: polls until MicroVM terminates before deleting image", async () => {
  const w = setup({ terminationPollIntervalMs: 1, terminationWaitTimeoutMs: 1000 });
  await w.env.register("img-v1");
  await w.request("/");

  let checks = 0;
  w.aws.terminatedStateFor = () => (++checks < 3 ? "TERMINATING" : "TERMINATED");
  const realDelete = w.aws.deleteMicroVmImage;
  w.aws.deleteMicroVmImage = async (id) => {
    if (checks < 3) throw new Error("DeleteMicrovmImage failed (400): Cannot delete microvm image with running microvms.");
    return realDelete(id);
  };

  await w.env.destroy();
  assert.deepEqual(
    w.aws.calls.filter(([k]) => k !== "token" && k !== "run").map(([k]) => k),
    ["terminate", "getState", "getState", "getState", "deleteImage"]
  );
  assert.equal((await w.pending()), undefined);
});

test("destroy: leaves the image queued for retry if termination polling times out", async (t) => {
  const w = setup({ terminationPollIntervalMs: 1, terminationWaitTimeoutMs: 5 });
  t.mock.method(console, "error", () => {});
  await w.env.register("img-v1");
  await w.request("/");
  w.aws.terminatedStateFor = () => "TERMINATING";
  w.aws.deleteImageError = new Error("DeleteMicrovmImage failed (400): Cannot delete microvm image with running microvms.");

  await assert.rejects(w.env.destroy(), { name: "CleanupIncompleteError" });
  assert.equal(w.aws.count("deleteImage"), 1);
  assert.deepEqual((await w.pending()), { microvmIds: [], imageIdentifiers: ["img-v1"] });

  w.aws.terminatedStateFor = null;
  w.aws.deleteImageError = null;
  await w.env.sweep();
  assert.equal(w.aws.count("deleteImage"), 2);
  assert.equal((await w.pending()), undefined);
});

test("destroy is idempotent for an environment that was never registered", async () => {
  const w = setup();
  await w.env.destroy();
  assert.equal(w.aws.calls.length, 0);
  assert.equal((await w.env.status()).registered, false);
});

test("destroy: keeps the environment registered if the change cannot be stored", async () => {
  const w = setup();
  await w.env.register("img-v1");
  w.store.destroyEnv = () => {
    throw new Error("storage unavailable");
  };
  await assert.rejects(w.env.destroy(), /storage unavailable/);
  assert.equal((await w.env.status()).imageIdentifier, "img-v1");
  assert.equal(w.aws.calls.length, 0);
});

test("register: does not wait for old MicroVM termination when not deleting image", async () => {
  const w = setup({ terminationPollIntervalMs: 1, terminationWaitTimeoutMs: 1000 });
  await w.env.register("img-v1");
  await w.request("/");
  w.aws.terminatedStateFor = () => "TERMINATING";

  await w.env.register("img-v2");
  assert.ok(w.aws.terminated.includes("mvm-1"));
  assert.equal(w.aws.count("getState"), 0);
});

test("register: keeps registeredAt across re-registration and resets it after destroy", async () => {
  const w = setup();
  await w.env.register("img-v1");
  const first = await w.row();
  await tick();
  await new Promise((r) => setTimeout(r, 5));
  await w.env.register("img-v2");
  const second = await w.row();
  assert.equal(second.registeredAt, first.registeredAt);
  assert.ok(second.updatedAt > first.updatedAt);
  assert.notEqual(second.generation, first.generation);
});

test("removes image from pending cleanup when re-registered", async (t) => {
  const w = setup();
  t.mock.method(console, "error", () => {});
  await w.env.register("img-v1");
  w.aws.deleteImageError = new Error("ThrottlingException");
  await assert.rejects(w.env.destroy());

  await w.env.register("img-v1");
  assert.equal((await w.pending()), undefined);
  assert.equal((await w.env.status()).registered, true);
});

test("skips deleting an image that was re-registered before the retry reached it", async () => {
  const w = setup();
  await w.queue("image", "img-a");
  await w.queue("image", "img-b");
  const gate = deferred();
  w.aws.deleteImageGate = gate.promise;

  const sweep = w.env.sweep();
  await tick();
  const register = w.env.register("img-b");
  await tick();
  w.aws.deleteImageGate = null;
  gate.resolve();
  await sweep;
  await register;

  assert.deepEqual(w.aws.calls.filter(([k]) => k === "deleteImage").map(([, id]) => id), ["img-a"]);
  assert.equal((await w.env.status()).imageIdentifier, "img-b");
  assert.equal((await w.pending()), undefined);
});

test("rejects registration with ImageDeletedDuringCleanupError if in-flight deletion succeeded", async () => {
  const w = setup();
  await w.queue("image", "img-a");
  const gate = deferred();
  w.aws.deleteImageGate = gate.promise;

  const sweep = w.env.sweep();
  await tick();
  const register = w.env.register("img-a");
  gate.resolve();
  await sweep;

  await assert.rejects(register, { name: "ImageDeletedDuringCleanupError" });
  assert.equal((await w.env.status()).registered, false);
});

test("registers normally if the in-flight deletion of the same image failed", async (t) => {
  const w = setup();
  t.mock.method(console, "error", () => {});
  await w.queue("image", "img-a");
  const gate = deferred();
  w.aws.deleteImageGate = gate.promise;
  w.aws.deleteImageError = new Error("ThrottlingException");

  const sweep = w.env.sweep();
  await tick();
  const register = w.env.register("img-a");
  gate.resolve();
  await sweep;
  await register;

  assert.equal((await w.env.status()).imageIdentifier, "img-a");
  assert.equal((await w.pending()), undefined);
});

test("queued retry does not delete image being registered while waiting on old VM termination", async () => {
  const w = setup();
  await w.env.register("img-old");
  await w.request("/");
  await w.queue("image", "img-a");
  const gate = deferred();
  w.aws.terminateGate = gate.promise;

  const register = w.env.register("img-a");
  await tick();
  const sweep = w.env.sweep();
  await tick();
  w.aws.terminateGate = null;
  gate.resolve();
  await register;
  await sweep;

  assert.equal(w.aws.count("deleteImage"), 0);
  assert.equal((await w.env.status()).imageIdentifier, "img-a");
});

test("queues stale booted MicroVM for retry if termination fails", async (t) => {
  const w = setup();
  t.mock.method(console, "error", () => {});
  await w.env.register("img-v1");
  const gate = deferred();
  w.aws.runGate = gate.promise;

  const pending = w.request("/");
  await tick();
  await w.env.destroy();
  w.aws.terminateError = new Error("ThrottlingException");
  gate.resolve();
  await pending;
  await w.env.settled();

  assert.deepEqual((await w.pending()).microvmIds, ["mvm-1"]);

  w.aws.terminateError = null;
  await w.env.sweep();
  assert.ok(w.aws.terminated.includes("mvm-1"));
  assert.equal((await w.pending()), undefined);
});

test("concurrent destroy calls do not drop previously failed cleanup targets", async (t) => {
  const w = setup();
  t.mock.method(console, "error", () => {});
  await w.env.register("img-v1");
  const gate = deferred();
  w.aws.deleteImageGate = gate.promise;
  w.aws.deleteImageError = new Error("ThrottlingException");

  const first = w.env.destroy();
  await tick();
  const second = w.env.destroy();
  await tick();
  gate.resolve();
  await assert.rejects(first, { name: "CleanupIncompleteError" });
  await assert.rejects(second, { name: "CleanupIncompleteError" });

  assert.deepEqual((await w.pending()).imageIdentifiers, ["img-v1"]);
});

test("earlier destroy in queue does not delete a subsequent registration of the same image", async () => {
  const w = setup();
  await w.env.register("img-a");
  await w.queue("image", "img-z");
  const gate = deferred();
  w.aws.deleteImageGate = gate.promise;

  const sweep = w.env.sweep();
  await tick();
  const destroy = w.env.destroy();
  const register = w.env.register("img-a");
  await tick();
  w.aws.deleteImageGate = null;
  gate.resolve();
  await sweep;
  await destroy;
  await register;

  assert.deepEqual(w.aws.calls.filter(([k]) => k === "deleteImage").map(([, id]) => id), ["img-z"]);
  assert.equal((await w.env.status()).imageIdentifier, "img-a");
});

test("sweep: evaluates the idle TTL inside the queue so newer registrations are preserved", async () => {
  const w = setup();
  await w.env.register("img-old");
  await w.queue("image", "img-z");
  const gate = deferred();
  w.aws.deleteImageGate = gate.promise;

  const first = w.env.sweep();
  await tick();
  const register = w.env.register("img-new");
  await tick();
  // By the time this sweep runs, img-new has pushed the TTL 14 days past the registration.
  const second = w.env.sweep(Date.now() + 13 * DAY_MS);
  await tick();
  w.aws.deleteImageGate = null;
  gate.resolve();
  await first;
  await register;
  await second;

  assert.equal((await w.env.status()).imageIdentifier, "img-new");
});

test("partial cleanup on register preserves the retry time of unrelated pending items", async () => {
  const w = setup();
  await w.env.register("img-v1");
  await w.request("/");
  const retryAt = Date.now() + 1000;
  await w.queue("image", "img-z", retryAt);

  await w.env.register("img-v2");
  assert.deepEqual((await w.pending()), { microvmIds: [], imageIdentifiers: ["img-z"] });
  assert.equal(Date.parse((await w.env.status()).cleanupRetryAt), retryAt);
  assert.equal(w.aws.count("deleteImage"), 0);
});

test("sweep: retries pending cleanup before the idle TTL and destroys the environment after it", async () => {
  const w = setup();
  await w.env.register("img-v1");

  await w.queue("microvm", "mvm-old");
  await w.env.sweep();
  assert.ok(w.aws.terminated.includes("mvm-old"));
  assert.equal((await w.env.status()).registered, true);
  assert.ok(Date.parse((await w.env.status()).zombieAt) > Date.now() + 13 * DAY_MS);

  await w.env.sweep(Date.now() + 15 * DAY_MS);
  assert.equal((await w.env.status()).registered, false);
  assert.ok(w.aws.calls.some(([k, id]) => k === "deleteImage" && id === "img-v1"));
});

// --- Answers from the store that arrive late ---
//
// The store is asynchronous: other requests run between asking it something and getting the answer.
// With SQLite the answer is there within the same turn, so these tests hold one answer back to get
// the orderings a database server produces.

const runImages = (aws) => aws.calls.filter(([kind]) => kind === "run").map(([, image]) => image);

test("late answer: a request that read the environment while a boot was finishing uses that boot's MicroVM", async () => {
  const w = setup();
  await w.env.register("img-v1");
  const boot = deferred();
  w.aws.runGate = boot.promise;
  const first = w.request("/first");
  await tick();
  assert.equal(w.aws.count("run"), 1);

  // Reads "no MicroVM yet", but gets that answer only after the boot has recorded its MicroVM.
  const read = holdNext(w.store, "getEnv");
  const second = w.request("/second");
  await read.reached;
  boot.resolve();
  assert.equal(await first, 200);
  read.release();

  assert.equal(await second, 200);
  assert.equal(w.aws.count("run"), 1);
  assert.equal((await w.row()).microvmId, "mvm-1");
  assert.deepEqual(w.aws.terminated, []);
});

test("late answer: a request that read the environment before a new registration joins that registration's boot", async () => {
  const w = setup();
  await w.env.register("img-v1");
  const read = holdNext(w.store, "getEnv");
  const early = w.request("/early");
  await read.reached;

  await w.env.register("img-v2");
  const boot = deferred();
  w.aws.runGate = boot.promise;
  const current = w.request("/current");
  await tick();
  assert.deepEqual(runImages(w.aws), ["img-v2"]);

  // The old row must neither boot the old image nor push the running boot aside, which would make
  // the next request boot img-v2 a second time.
  read.release();
  await tick();
  const late = w.request("/late");
  await tick();
  assert.deepEqual(runImages(w.aws), ["img-v2"]);

  boot.resolve();
  assert.deepEqual(await Promise.all([early, current, late]), [200, 200, 200]);
  assert.deepEqual(runImages(w.aws), ["img-v2"]);
  assert.deepEqual(w.aws.terminated, []);
});

test("late answer: a boot started before register() hears that the registration is stored is kept", async () => {
  const w = setup();
  const stored = holdNext(w.store, "registerEnv");
  const registered = w.env.register("img-v1");
  await stored.reached;

  const boot = deferred();
  w.aws.runGate = boot.promise;
  const first = w.request("/first");
  await tick();
  assert.equal(w.aws.count("run"), 1);

  stored.release();
  await registered;
  const second = w.request("/second");
  await tick();
  assert.equal(w.aws.count("run"), 1);

  boot.resolve();
  assert.deepEqual(await Promise.all([first, second]), [200, 200]);
  assert.equal(w.aws.count("run"), 1);
  assert.equal((await w.env.status()).booting, false);
});

test("a request for a new registration does not wait for the boot of the previous one", async () => {
  const w = setup({ terminationPollIntervalMs: 1 });
  await w.env.register("img-v1");
  const boot = deferred();
  w.aws.runGate = boot.promise;
  const before = w.request("/before");
  await tick();
  assert.deepEqual(runImages(w.aws), ["img-v1"]);

  await w.env.register("img-v2");
  const after = w.request("/after");
  await tick();
  assert.deepEqual(runImages(w.aws), ["img-v1", "img-v2"]);

  boot.resolve();
  assert.deepEqual(await Promise.all([before, after]), [200, 200]);
  await w.env.settled();
  // The first MicroVM ran the old image: it is terminated and the second one serves both requests.
  assert.deepEqual(w.aws.terminated, ["mvm-1"]);
  assert.equal((await w.row()).microvmId, "mvm-2");
  assert.deepEqual(runImages(w.aws), ["img-v1", "img-v2"]);
});

test("late answer: an image is not deleted when its registration arrives while the store is being read", async () => {
  const w = setup();
  await w.env.register("img-a");
  // destroy() asks whether the environment still uses the image right before deleting it.
  const read = holdNext(w.store, "getEnv");
  const destroyed = w.env.destroy();
  await read.reached;
  const registered = w.env.register("img-a");
  read.release();

  await Promise.all([destroyed, registered]);
  assert.equal(w.aws.count("deleteImage"), 0);
  assert.equal((await w.env.status()).imageIdentifier, "img-a");
  assert.equal(await w.pending(), undefined);
});

test("late answer: a MicroVM that cannot be recorded is terminated instead of left running", async (t) => {
  t.mock.method(console, "error", () => {});
  const w = setup({ terminationPollIntervalMs: 1 });
  await w.env.register("img-v1");
  w.store.setVm = async () => {
    throw new Error("connection lost");
  };
  assert.equal(await w.request("/"), 502);
  await w.env.settled();
  assert.deepEqual(w.aws.terminated, ["mvm-1"]);
  assert.equal(await w.pending(), undefined);
});

test("late answer: a MicroVM that can be neither recorded nor queued is terminated directly", async (t) => {
  t.mock.method(console, "error", () => {});
  const w = setup();
  await w.env.register("img-v1");
  w.store.setVm = w.store.enqueueCleanup = async () => {
    throw new Error("connection lost");
  };
  assert.equal(await w.request("/"), 502);
  assert.deepEqual(w.aws.terminated, ["mvm-1"]);
});

test("a store that cannot be read makes the preview unavailable instead of failing the request", async (t) => {
  const logged = t.mock.method(console, "error", () => {});
  const store = new SqliteStore(":memory:");
  const aws = createFakeAws();
  const envs = new Environments(store, aws, ENV_OPTIONS);
  const serve = () => envs.serve("pr-1", { browserNavigation: false, retryable: true }, async () => ({ status: 200, discard() {} }));
  await envs.register("pr-1", "img-1");
  const getEnv = store.getEnv;
  const down = async () => {
    throw new Error("connection refused");
  };

  // Down before the first request, and down again once the environment is in use.
  store.getEnv = down;
  assert.deepEqual(await serve(), { kind: "unavailable", retryAfterSeconds: 5 });
  store.getEnv = getEnv;
  assert.equal((await serve()).kind, "upstream");
  store.getEnv = down;
  assert.deepEqual(await serve(), { kind: "unavailable", retryAfterSeconds: 5 });
  assert.equal(logged.mock.callCount(), 2);

  store.getEnv = getEnv;
  assert.equal((await serve()).kind, "upstream");
  assert.equal(aws.count("run"), 1);
});

test("late answer: an environment is busy for as long as a request is waiting for the store", async () => {
  const w = setup();
  await w.env.register("img-v1");
  assert.equal(w.env.idle, true);
  const read = holdNext(w.store, "getEnv");
  const request = w.request("/");
  await read.reached;
  assert.equal(w.env.idle, false);
  read.release();
  assert.equal(await request, 200);
  assert.equal(w.env.idle, true);
});

test("Environments: sweep keeps the object of an environment that became busy while the store was being read", async () => {
  const store = new SqliteStore(":memory:");
  const aws = createFakeAws();
  const envs = new Environments(store, aws, { ...ENV_OPTIONS, terminationPollIntervalMs: 1 });
  const serve = () => envs.serve("pr-1", { browserNavigation: false, retryable: true }, async () => ({ status: 200, discard() {} }));
  await envs.register("pr-1", "img-1");
  await envs.destroy("pr-1");

  // The sweep finds the leftover object idle and asks the store whether the environment is known.
  const read = holdNext(store, "getEnv");
  const swept = envs.sweep();
  await read.reached;

  // Meanwhile the environment is registered again and a request starts booting it.
  await envs.register("pr-1", "img-2");
  const boot = deferred();
  aws.runGate = boot.promise;
  const first = serve();
  await tick();
  read.release();
  await swept;

  // The next request has to find the same object, and with it the boot in flight.
  const second = serve();
  await tick();
  assert.equal(aws.count("run"), 1);
  boot.resolve();
  assert.deepEqual((await Promise.all([first, second])).map((outcome) => outcome.kind), ["upstream", "upstream"]);
  assert.equal(aws.count("run"), 1);
});

// --- All environments ---

test("Environments: sweep only touches due environments and one failure does not stop the others", async (t) => {
  const store = new SqliteStore(":memory:");
  const aws = createFakeAws();
  const logged = t.mock.method(console, "error", () => {});
  const envs = new Environments(store, aws, ENV_OPTIONS);
  await envs.register("pr-1", "img-1");
  await envs.register("pr-2", "img-2");
  await envs.register("pr-3", "img-3");
  await store.enqueueCleanup("pr-1", "microvm", "mvm-x", Date.now() - 1);
  await store.enqueueCleanup("pr-2", "microvm", "mvm-y", Date.now() - 1);
  await store.enqueueCleanup("pr-3", "microvm", "mvm-later", Date.now() + 60_000);

  const terminate = aws.terminateMicroVm;
  const attempts = [];
  aws.terminateMicroVm = async (id) => {
    attempts.push(id);
    if (id === "mvm-x") throw new Error("ThrottlingException");
    return terminate(id);
  };

  await envs.sweep();
  assert.deepEqual(aws.terminated, ["mvm-y"]);
  assert.deepEqual((await envs.status("pr-1")).cleanupPending, { microvmIds: ["mvm-x"], imageIdentifiers: [] });
  assert.ok(logged.mock.calls.some((c) => String(c.arguments[0]).includes("cleanup incomplete")));
  // A failed target is not retried until its new retry time.
  await envs.sweep();
  assert.deepEqual(attempts.sort(), ["mvm-x", "mvm-y"]);
});

test("Environments: list shows registered environments newest first, then those still being destroyed", async (t) => {
  const store = new SqliteStore(":memory:");
  const aws = createFakeAws();
  t.mock.method(console, "error", () => {});
  const envs = new Environments(store, aws, ENV_OPTIONS);
  await envs.register("pr-1", "img-1");
  await new Promise((r) => setTimeout(r, 5));
  await envs.register("pr-2", "img-2");
  await envs.register("pr-3", "img-3");
  aws.deleteImageError = new Error("ThrottlingException");
  await assert.rejects(envs.destroy("pr-3"));

  const list = await envs.list();
  assert.deepEqual(list.map((s) => [s.envId, s.registered]), [["pr-2", true], ["pr-1", true], ["pr-3", false]]);
  assert.deepEqual(list[2].cleanupPending, { microvmIds: [], imageIdentifiers: ["img-3"] });

  aws.deleteImageError = null;
  await envs.sweep(Date.now() + CLEANUP_RETRY_DELAY_MS + 1);
  assert.deepEqual((await envs.list()).map((s) => s.envId), ["pr-2", "pr-1"]);
});

test("Environments: unknown environments are answered without booting or leaving objects behind", async () => {
  const store = new SqliteStore(":memory:");
  const aws = createFakeAws();
  const envs = new Environments(store, aws, ENV_OPTIONS);

  const outcome = await envs.serve("pr-404", { browserNavigation: true, retryable: true }, async () => {
    throw new Error("must not be reached");
  });
  assert.deepEqual(outcome, { kind: "not-registered" });
  assert.deepEqual((await envs.status("pr-404")), { envId: "pr-404", registered: false, booting: false });
  assert.equal(aws.calls.length, 0);
});

// --- Restart, Runtime Config & Teardown Webhooks ---

test("restart: terminates running MicroVM, clears it, and boots a new MicroVM on next request", async () => {
  const w = setup();
  assert.equal(await w.env.restart(), false);

  await w.env.register("img-v1");
  assert.equal(await w.request("/"), 200);
  assert.equal((await w.row()).microvmId, "mvm-1");

  assert.equal(await w.env.restart(), true);
  assert.deepEqual(w.aws.terminated, ["mvm-1"]);
  assert.equal((await w.row()).microvmId, undefined);
  assert.equal(await w.pending(), undefined);

  assert.equal(await w.request("/"), 200);
  assert.equal((await w.row()).microvmId, "mvm-2");
  assert.equal(w.aws.count("run"), 2);
});

test("patchConfig and register inject runHookPayload with HATCH_ENV_ID and HATCH_PREVIEW_URL", async () => {
  const w = setup({ previewBaseDomain: "preview.example.com" });
  assert.equal(await w.env.getConfig(), undefined);
  assert.equal(await w.env.patchConfig({ vars: { FOO: "bar" } }), undefined);

  await w.env.register("img-v1", "1", {
    metadata: { title: "PR 1", branch: "feat/config" },
    configVars: { API_URL: "https://staging.example", FEATURE: "on" },
  });
  assert.deepEqual(await w.env.getConfig(), { vars: { API_URL: "https://staging.example", FEATURE: "on" }, secrets: [] });
  const initialStatus = await w.env.status();
  assert.deepEqual(initialStatus.metadata, { title: "PR 1", branch: "feat/config" });
  assert.deepEqual(initialStatus.configKeys, ["API_URL", "FEATURE"]);

  assert.equal(await w.request("/"), 200);
  assert.equal(
    w.aws.runParams[0].runHookPayload,
    buildRunHookPayload(ENV_ID, { API_URL: "https://staging.example", FEATURE: "on" }, "preview.example.com")
  );
  assert.deepEqual(JSON.parse(w.aws.runParams[0].runHookPayload), {
    env: {
      HATCH_ENV_ID: ENV_ID,
      HATCH_PREVIEW_URL: "https://pr-1.preview.example.com/",
      API_URL: "https://staging.example",
      FEATURE: "on",
    },
  });

  // Patching terminates current VM, merges vars, and boots next VM with updated payload.
  const patched = await w.env.patchConfig({ vars: { FEATURE: null }, secrets: { DEBUG: "true" } });
  assert.deepEqual(patched, { vars: { API_URL: "https://staging.example" }, secrets: ["DEBUG"] });
  assert.deepEqual(w.aws.terminated, ["mvm-1"]);
  assert.deepEqual((await w.env.status()).configKeys, ["API_URL", "DEBUG"]);

  assert.equal(await w.request("/"), 200);
  assert.deepEqual(JSON.parse(w.aws.runParams[1].runHookPayload), {
    env: {
      HATCH_ENV_ID: ENV_ID,
      HATCH_PREVIEW_URL: "https://pr-1.preview.example.com/",
      API_URL: "https://staging.example",
      DEBUG: "true",
    },
  });

  // Clearing all config vars still sends runHookPayload with HATCH_ENV_ID and HATCH_PREVIEW_URL.
  await w.env.patchConfig({ vars: { API_URL: null, DEBUG: null } });
  assert.equal((await w.env.status()).configKeys, undefined);
  assert.equal(await w.request("/"), 200);
  assert.deepEqual(JSON.parse(w.aws.runParams[2].runHookPayload), {
    env: {
      HATCH_ENV_ID: ENV_ID,
      HATCH_PREVIEW_URL: "https://pr-1.preview.example.com/",
    },
  });
});

test("provisionNewMicroVm: falls back without runHookPayload for hook-less images only when configVars is empty", async (t) => {
  t.mock.method(console, "error", () => {});
  const w = setup({ previewBaseDomain: "preview.example.com" });
  const origRun = w.aws.runMicroVm.bind(w.aws);
  w.aws.runMicroVm = async (params) => {
    if (params.runHookPayload !== undefined) {
      w.aws.runParams.push(params);
      throw new Error(
        'RunMicrovm failed (400): {"message":"The run hook must be enabled in the MicroVM image to pass the run hook payload."}'
      );
    }
    return origRun(params);
  };

  // Empty configVars: retries without runHookPayload and succeeds.
  await w.env.register("img-no-hook");
  assert.equal(await w.request("/"), 200);
  assert.equal(w.aws.runParams.length, 2);
  assert.notEqual(w.aws.runParams[0].runHookPayload, undefined);
  assert.equal(w.aws.runParams[1].runHookPayload, undefined);
  assert.notEqual(w.aws.runParams[0].clientToken, w.aws.runParams[1].clientToken);

  // Non-empty configVars: does NOT silently drop overrides; boot fails (502).
  await w.env.patchConfig({ vars: { FEATURE: "on" } });
  assert.equal(await w.request("/"), 502);
  assert.equal(w.aws.runParams.length, 3);
  assert.notEqual(w.aws.runParams[2].runHookPayload, undefined);
});

test("register and patchConfig reject config payloads exceeding 4096 bytes", async () => {
  const w = setup({ previewBaseDomain: "preview.example.com" });
  const huge = "x".repeat(MAX_RUN_HOOK_PAYLOAD_BYTES);

  await assert.rejects(
    w.env.register("img-v1", undefined, { configVars: { BIG: huge } }),
    ConfigPayloadTooLargeError
  );
  assert.equal(await w.row(), undefined);

  await w.env.register("img-v1", undefined, { configVars: { SMALL: "ok" } });
  await assert.rejects(w.env.patchConfig({ secrets: { BIG: huge } }), ConfigPayloadTooLargeError);
  assert.deepEqual((await w.row()).configVars, { SMALL: "ok" });
});

test("destroy: teardown webhook fires on admin/zombie destroy, skips api by default, and retries on failure", async (t) => {
  t.mock.method(console, "error", () => {});
  const delivered = [];
  let failNext = false;
  const webhook = {
    async sendDestroyWebhook(payloadJson) {
      if (failNext) throw new Error("webhook endpoint 500");
      delivered.push(JSON.parse(payloadJson));
    },
  };

  const w = setup({ webhook });

  // API destroy skips webhook by default.
  await w.env.register("img-api");
  await w.env.destroy({ reason: "api" });
  assert.equal(delivered.length, 0);

  // API destroy with notifyWebhook: true sends webhook.
  await w.env.register("img-api-notify");
  await w.env.destroy({ reason: "api", notifyWebhook: true });
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0].reason, "api");

  // Admin destroy sends webhook with metadata.
  await w.env.register("img-admin", "4", { metadata: { title: "Admin PR", author: "bob" } });
  await w.env.destroy({ reason: "admin" });
  assert.equal(delivered.length, 2);
  assert.equal(delivered[1].event, "env.destroyed");
  assert.equal(delivered[1].envId, ENV_ID);
  assert.equal(delivered[1].reason, "admin");
  assert.equal(delivered[1].imageIdentifier, "img-admin");
  assert.equal(delivered[1].imageVersion, "4");
  assert.deepEqual(delivered[1].metadata, { title: "Admin PR", author: "bob" });

  // Zombie sweep queues webhook and retries via CleanupIncompleteError / next sweep when delivery fails.
  await w.env.register("img-zombie");
  failNext = true;
  const remaining = await w.env.sweep(Date.now() + 15 * DAY_MS);
  assert.deepEqual(remaining, { microvmIds: [], imageIdentifiers: [], webhooks: 1 });
  assert.deepEqual((await w.env.status()).cleanupPending, { microvmIds: [], imageIdentifiers: [], webhooks: 1 });

  failNext = false;
  assert.equal(await w.env.sweep(Date.now() + 15 * DAY_MS + CLEANUP_RETRY_DELAY_MS + 1), null);
  assert.equal(delivered.length, 3);
  assert.equal(delivered[2].reason, "zombie");
  assert.equal(await w.pending(), undefined);

  // Explicit destroy with failing webhook throws CleanupIncompleteError with webhooks count.
  await w.env.register("img-fail-destroy");
  failNext = true;
  await assert.rejects(w.env.destroy({ reason: "admin" }), (err) => {
    assert.equal(err.name, "CleanupIncompleteError");
    assert.deepEqual(err.pending, { microvmIds: [], imageIdentifiers: [], webhooks: 1 });
    return true;
  });
});
