import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import http from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const REGISTER_SCRIPT = resolve("actions/deploy/register.sh");

/** A stand-in for the hatch Management API that records what the script sends. */
async function fakeHatch(t, { config = null, registerStatus = 200 } = {}) {
  const requests = [];
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => (raw += chunk));
    req.on("end", () => {
      const body = raw.trim() ? JSON.parse(raw) : undefined;
      requests.push({ method: req.method, path: req.url, secret: req.headers["x-ci-secret"], body });
      const send = (status, json) => {
        res.writeHead(status, { "Content-Type": "application/json" });
        res.end(JSON.stringify(json));
      };
      if (req.method === "GET" && req.url.endsWith("/config")) {
        return config ? send(200, { envId: "pr-1", ...config }) : send(404, { error: "Environment is not registered" });
      }
      if (req.method === "POST" && req.url.endsWith("/register")) {
        return registerStatus === 200 ? send(200, { ok: true }) : send(registerStatus, { error: "metadata.title is bad" });
      }
      if (req.method === "PATCH" && req.url.endsWith("/config")) {
        return send(200, { ok: true, vars: { READABLE: "readable-value-from-hatch" }, secrets: [] });
      }
      send(500, { error: "unexpected request" });
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => new Promise((r) => server.close(r)));
  return { requests, url: `http://127.0.0.1:${server.address().port}/` };
}

function run(url, env = {}) {
  return execFileAsync("bash", [REGISTER_SCRIPT], {
    env: {
      PATH: process.env.PATH,
      API_BASE_URL: url,
      CI_WEBHOOK_SECRET: "ci-secret",
      ENV_ID: "pr-1",
      IMAGE_ARN: "arn:aws:lambda:us-east-1:123456789012:microvm-image:preview-pr-1",
      ...env,
    },
  });
}

test("register.sh: a first deploy sends every Config Var with the registration", async (t) => {
  const hatch = await fakeHatch(t);
  const { stdout } = await run(hatch.url, {
    VARS_JSON: '{"A":"1"}',
    SEED_VARS_JSON: '{"B":"2"}',
    SECRETS_JSON: '{"S":"always"}',
    SEED_SECRETS_JSON: '{"T":"seed"}',
    METADATA_JSON: JSON.stringify({ title: "x".repeat(300), branch: "feature", unknown: "dropped" }),
  });

  assert.deepEqual(
    hatch.requests.map((r) => `${r.method} ${r.path}`),
    ["GET /api/envs/pr-1/config", "POST /api/envs/pr-1/register"]
  );
  assert.ok(hatch.requests.every((r) => r.secret === "ci-secret"));
  const body = hatch.requests[1].body;
  assert.equal(body.imageIdentifier, "arn:aws:lambda:us-east-1:123456789012:microvm-image:preview-pr-1");
  assert.deepEqual(body.config, { A: "1", B: "2" });
  assert.deepEqual(body.secrets, { S: "always", T: "seed" });
  assert.deepEqual(body.metadata, { title: "x".repeat(256), branch: "feature" });
  assert.match(stdout, /env_existed=false/);
});

test("register.sh: a later deploy registers the image alone, seeds only missing keys, and rewrites the rest", async (t) => {
  const hatch = await fakeHatch(t, { config: { vars: { B: "edited in the Admin UI" }, secrets: ["T"] } });
  const { stdout, stderr } = await run(hatch.url, {
    VARS_JSON: '{"A":"1"}',
    SEED_VARS_JSON: '{"B":"2","C":"3"}',
    SECRETS_JSON: '{"S":"always"}',
    SEED_SECRETS_JSON: '{"T":"seed","U":"new-seed"}',
  });

  assert.deepEqual(
    hatch.requests.map((r) => `${r.method} ${r.path}`),
    ["GET /api/envs/pr-1/config", "POST /api/envs/pr-1/register", "PATCH /api/envs/pr-1/config"]
  );
  // Config Vars sent with a registration would replace all of them.
  assert.deepEqual(Object.keys(hatch.requests[1].body), ["imageIdentifier"]);
  assert.deepEqual(hatch.requests[2].body, { vars: { C: "3", A: "1" }, secrets: { U: "new-seed", S: "always" } });
  assert.match(stdout, /env_existed=true/);
  // Names are logged; values, including the ones hatch answers with, are not.
  assert.match(stdout, /updated Config Vars: A, C, S, U/);
  assert.doesNotMatch(stdout + stderr, /always|new-seed|readable-value-from-hatch/);
});

test("register.sh: a seed key that exists under the other kind is left alone, and nothing to write means no PATCH", async (t) => {
  const hatch = await fakeHatch(t, { config: { vars: { T: "readable now" }, secrets: ["B"] } });
  await run(hatch.url, { SEED_VARS_JSON: '{"B":"2"}', SEED_SECRETS_JSON: '{"T":"seed"}' });
  assert.deepEqual(
    hatch.requests.map((r) => r.method),
    ["GET", "POST"]
  );
});

test("register.sh: rejects an input that is not an object of strings without printing it", async (t) => {
  const hatch = await fakeHatch(t);
  await assert.rejects(run(hatch.url, { SECRETS_JSON: '{"S":{"nested":"hunter2"}}' }), (err) => {
    assert.match(err.stderr, /SECRETS_JSON must be a JSON object/);
    assert.doesNotMatch(err.stdout + err.stderr, /hunter2/);
    return true;
  });
  assert.equal(hatch.requests.length, 0);
});

test("register.sh: reports the error hatch answers with and fails", async (t) => {
  const hatch = await fakeHatch(t, { registerStatus: 400 });
  await assert.rejects(run(hatch.url), (err) => {
    assert.match(err.stderr, /hatch register failed \(HTTP 400\): metadata\.title is bad/);
    return true;
  });
});

test("register.sh: writes env_existed to GITHUB_OUTPUT when it is set, and not to stdout", async (t) => {
  const hatch = await fakeHatch(t);
  const dir = await mkdtemp(join(tmpdir(), "hatch-register-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const output = join(dir, "github-output");
  const { stdout } = await run(hatch.url, { GITHUB_OUTPUT: output });
  assert.equal(await readFile(output, "utf8"), "env_existed=false\n");
  assert.doesNotMatch(stdout, /env_existed/);
});

test("register.sh: a key written on every deploy wins over a seed of the same name, of either kind", async (t) => {
  const first = await fakeHatch(t);
  const env = {
    VARS_JSON: '{"A":"readable"}',
    SECRETS_JSON: '{"S":"secret"}',
    SEED_VARS_JSON: '{"S":"seed","B":"2"}',
    SEED_SECRETS_JSON: '{"A":"seed","T":"3"}',
  };
  await run(first.url, env);
  assert.deepEqual(first.requests[1].body.config, { B: "2", A: "readable" });
  assert.deepEqual(first.requests[1].body.secrets, { T: "3", S: "secret" });

  const later = await fakeHatch(t, { config: { vars: {}, secrets: [] } });
  await run(later.url, env);
  assert.deepEqual(later.requests[2].body, { vars: { B: "2", A: "readable" }, secrets: { T: "3", S: "secret" } });
});
