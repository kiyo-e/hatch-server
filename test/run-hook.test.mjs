import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import net from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

async function freePort() {
  return new Promise((resolvePort, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close((err) => (err ? reject(err) : resolvePort(port)));
    });
  });
}

test("hatch-run-hook: injects runHookPayload env vars, waits until child port is ready, and restarts cleanly", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "hatch-run-hook-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const childScript = join(dir, "child.mjs");
  await writeFile(
    childScript,
    `
import http from "node:http";
const port = Number(process.env.HATCH_APP_PORT);
const srv = http.createServer((_req, res) => {
  res.writeHead(200, { "Content-Type": "application/json" });
  res.end(JSON.stringify({
    FEATURE_X: process.env.FEATURE_X ?? null,
    HATCH_ENV_ID: process.env.HATCH_ENV_ID ?? null,
    PID: process.pid,
  }));
});
srv.listen(port, "127.0.0.1");
process.on("SIGTERM", () => srv.close(() => process.exit(0)));
`
  );

  const hookPort = await freePort();
  const appPort = await freePort();
  const hookScript = resolve("examples/github-actions/scripts/hatch-run-hook.mjs");

  const proc = spawn(process.execPath, [hookScript, "--", process.execPath, childScript], {
    env: {
      ...process.env,
      HATCH_HOOK_HOST: "127.0.0.1",
      HATCH_HOOK_PORT: String(hookPort),
      HATCH_APP_HOST: "127.0.0.1",
      HATCH_APP_PORT: String(appPort),
      HATCH_READY_TIMEOUT_MS: "5000",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });

  t.after(() => {
    if (proc.exitCode === null && proc.signalCode === null) {
      proc.kill("SIGTERM");
    }
  });

  await new Promise((resolveReady, rejectReady) => {
    const timer = setTimeout(() => rejectReady(new Error("Timed out waiting for hook listener")), 5000);
    let out = "";
    proc.stdout.on("data", (chunk) => {
      out += chunk.toString();
      if (out.includes("listening on")) {
        clearTimeout(timer);
        resolveReady();
      }
    });
    proc.once("exit", (code) => {
      clearTimeout(timer);
      rejectReady(new Error(`Hook process exited early (${code})`));
    });
  });

  // 0. Lifecycle readiness/suspend hooks on AWS runtime path return 200
  const readyRes = await fetch(`http://127.0.0.1:${hookPort}/aws/lambda-microvms/runtime/v1/ready`, {
    method: "POST",
  });
  assert.equal(readyRes.status, 200);

  // 1. AWS Lambda MicroVMs POST /aws/lambda-microvms/runtime/v1/run with { microvmId, runHookPayload }
  const res1 = await fetch(`http://127.0.0.1:${hookPort}/aws/lambda-microvms/runtime/v1/run`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      microvmId: "mvm-123",
      runHookPayload: JSON.stringify({ env: { FEATURE_X: "on", HATCH_ENV_ID: "pr-1" } }),
    }),
  });
  assert.equal(res1.status, 200);
  const body1 = await (await fetch(`http://127.0.0.1:${appPort}/`)).json();
  assert.equal(body1.FEATURE_X, "on");
  assert.equal(body1.HATCH_ENV_ID, "pr-1");

  // Malformed runHookPayload returns 400 without killing running child
  const badRes = await fetch(`http://127.0.0.1:${hookPort}/aws/lambda-microvms/runtime/v1/run`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ microvmId: "mvm-123", runHookPayload: "{not-json" }),
  });
  assert.equal(badRes.status, 400);

  // 2. Second POST (also supporting shorthand /run) restarts child with updated env vars
  const res2 = await fetch(`http://127.0.0.1:${hookPort}/run`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ env: { FEATURE_X: "off", HATCH_ENV_ID: "pr-2" } }),
  });
  assert.equal(res2.status, 200);
  const body2 = await (await fetch(`http://127.0.0.1:${appPort}/`)).json();
  assert.equal(body2.FEATURE_X, "off");
  assert.equal(body2.HATCH_ENV_ID, "pr-2");
  assert.notEqual(body2.PID, body1.PID);

  // Clean shutdown via SIGTERM
  const exited = new Promise((resolveExit) => proc.once("exit", (code) => resolveExit(code)));
  proc.kill("SIGTERM");
  assert.equal(await exited, 0);
});
