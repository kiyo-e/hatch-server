import test from "node:test";
import assert from "node:assert/strict";
import { execFile, execFileSync, spawn } from "node:child_process";
import { access, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import net from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

function hasCommand(cmd) {
  try {
    execFileSync("sh", ["-c", `command -v ${cmd}`], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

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

async function waitForListener(proc) {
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
}

const RUNTIMES = [
  {
    name: "node (hatch-run-hook.mjs)",
    cmd: process.execPath,
    baseArgs: [resolve("examples/github-actions/scripts/hatch-run-hook.mjs")],
    extraEnv: {},
    skip: false,
  },
  {
    name: "ruby --disable-gems (hatch-run-hook.rb)",
    cmd: "ruby",
    baseArgs: ["--disable-gems", resolve("examples/github-actions/scripts/hatch-run-hook.rb")],
    extraEnv: { HATCH_ORIG_RUBYOPT: "-W0", RUBYOPT: "" },
    skip: hasCommand("ruby") ? false : "ruby is not installed",
  },
];

for (const rt of RUNTIMES) {
  test(
    `${rt.name}: injects runHookPayload env vars, writes shell env file, runs release command, ignores reserved keys, and restarts cleanly`,
    { skip: rt.skip },
    async (t) => {
      const dir = await mkdtemp(join(tmpdir(), "hatch-run-hook-"));
      t.after(() => rm(dir, { recursive: true, force: true }));

      const envFile = join(dir, "hatch-runtime-env.sh");
      const forbiddenEnvFile = join(dir, "evil-env.sh");
      const forbiddenMarker = join(dir, "pwned.txt");
      const releaseLog = join(dir, "release.json");
      const childScript = join(dir, "child.mjs");
      await writeFile(
        childScript,
        `
import http from "node:http";
import { readFileSync } from "node:fs";
const port = Number(process.env.HATCH_APP_PORT);
const srv = http.createServer((req, res) => {
  if (req.url === "/crash") {
    res.writeHead(200);
    res.end("bye", () => process.exit(42));
    return;
  }
  let release = null;
  try { release = JSON.parse(readFileSync(${JSON.stringify(releaseLog)}, "utf8")); } catch {}
  res.writeHead(200, { "Content-Type": "application/json" });
  res.end(JSON.stringify({
    FEATURE_X: process.env.FEATURE_X ?? null,
    BAKED_VAR: process.env.BAKED_VAR ?? null,
    TRICKY: process.env.TRICKY ?? null,
    HATCH_ENV_ID: process.env.HATCH_ENV_ID ?? null,
    HATCH_ENV_FILE: process.env.HATCH_ENV_FILE ?? null,
    HATCH_RELEASE_COMMAND: process.env.HATCH_RELEASE_COMMAND ?? null,
    RUBYOPT: process.env.RUBYOPT ?? null,
    PID: process.pid,
    release,
  }));
});
srv.listen(port, "127.0.0.1");
process.on("SIGTERM", () => srv.close(() => process.exit(0)));
`
      );

      const releaseScript = join(dir, "migrate.mjs");
      await writeFile(
        releaseScript,
        `
import { writeFileSync } from "node:fs";
if (process.env.FAIL_MIGRATION === "1") {
  console.error("simulated migration failure");
  process.exit(1);
}
writeFileSync(${JSON.stringify(releaseLog)}, JSON.stringify({
  FEATURE_X: process.env.FEATURE_X ?? null,
  HATCH_ENV_ID: process.env.HATCH_ENV_ID ?? null,
  ranAt: Date.now(),
}));
`
      );

      const hookPort = await freePort();
      const appPort = await freePort();
      const imageReleaseCmd = `${JSON.stringify(process.execPath)} ${JSON.stringify(releaseScript)}`;

      const proc = spawn(rt.cmd, [...rt.baseArgs, "--", process.execPath, childScript], {
        env: {
          ...process.env,
          ...rt.extraEnv,
          BAKED_VAR: "from-image",
          HATCH_HOOK_HOST: "127.0.0.1",
          HATCH_HOOK_PORT: String(hookPort),
          HATCH_APP_HOST: "127.0.0.1",
          HATCH_APP_PORT: String(appPort),
          HATCH_ENV_FILE: envFile,
          HATCH_RELEASE_COMMAND: imageReleaseCmd,
          HATCH_READY_TIMEOUT_MS: "5000",
          HATCH_RELEASE_TIMEOUT_MS: "5000",
        },
        stdio: ["ignore", "pipe", "pipe"],
      });

      t.after(() => {
        if (proc.exitCode === null && proc.signalCode === null) {
          proc.kill("SIGTERM");
        }
      });

      await waitForListener(proc);

      // 0. Lifecycle readiness/suspend hooks on AWS runtime path return 200
      const readyRes = await fetch(`http://127.0.0.1:${hookPort}/aws/lambda-microvms/runtime/v1/ready`, {
        method: "POST",
      });
      assert.equal(readyRes.status, 200);

      // 1. AWS Lambda MicroVMs POST /aws/lambda-microvms/runtime/v1/run with { microvmId, runHookPayload }
      //    Attempted overrides of reserved HATCH_* wrapper control keys must be ignored.
      const trickyVal = "it's $HOME `uname`\nsecond line";
      const res1 = await fetch(`http://127.0.0.1:${hookPort}/aws/lambda-microvms/runtime/v1/run`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          microvmId: "mvm-123",
          runHookPayload: JSON.stringify({
            env: {
              FEATURE_X: "on",
              BAKED_VAR: "overridden",
              TRICKY: trickyVal,
              HATCH_ENV_ID: "pr-1",
              HATCH_RELEASE_COMMAND: `touch ${forbiddenMarker}`,
              HATCH_ENV_FILE: forbiddenEnvFile,
              HATCH_APP_PORT: "1",
            },
          }),
        }),
      });
      assert.equal(res1.status, 200);
      const body1 = await (await fetch(`http://127.0.0.1:${appPort}/`)).json();
      assert.equal(body1.FEATURE_X, "on");
      assert.equal(body1.BAKED_VAR, "overridden");
      assert.equal(body1.TRICKY, trickyVal);
      assert.equal(body1.HATCH_ENV_ID, "pr-1");
      assert.equal(body1.HATCH_ENV_FILE, envFile);
      assert.equal(body1.HATCH_RELEASE_COMMAND, imageReleaseCmd);
      if (rt.extraEnv.HATCH_ORIG_RUBYOPT) {
        assert.equal(body1.RUBYOPT, "-W0");
      }
      // Reserved payload keys did not execute arbitrary commands or write to arbitrary paths
      await assert.rejects(access(forbiddenMarker));
      await assert.rejects(access(forbiddenEnvFile));

      // Image-level release command ran BEFORE server ready and saw the runtime Config Vars
      assert.deepEqual(
        body1.release && { FEATURE_X: body1.release.FEATURE_X, HATCH_ENV_ID: body1.release.HATCH_ENV_ID },
        { FEATURE_X: "on", HATCH_ENV_ID: "pr-1" }
      );

      // Shell env file has 0600 permissions and safely exports tricky chars without shell evaluation
      const fileStat = await stat(envFile);
      assert.equal(fileStat.mode & 0o777, 0o600);
      const shellDump1 = JSON.parse(
        (
          await execFileAsync(
            "/bin/sh",
            [
              "-c",
              `. ${JSON.stringify(envFile)} && ${JSON.stringify(process.execPath)} -e 'console.log(JSON.stringify({ FEATURE_X: process.env.FEATURE_X ?? null, BAKED_VAR: process.env.BAKED_VAR ?? null, TRICKY: process.env.TRICKY ?? null, HATCH_ENV_ID: process.env.HATCH_ENV_ID ?? null }))'`,
            ],
            { env: { ...process.env, BAKED_VAR: "from-image" } }
          )
        ).stdout
      );
      assert.deepEqual(shellDump1, {
        FEATURE_X: "on",
        BAKED_VAR: "overridden",
        TRICKY: trickyVal,
        HATCH_ENV_ID: "pr-1",
      });

      // Malformed runHookPayload returns 400 without killing running child
      const badRes = await fetch(`http://127.0.0.1:${hookPort}/aws/lambda-microvms/runtime/v1/run`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ microvmId: "mvm-123", runHookPayload: "{not-json" }),
      });
      assert.equal(badRes.status, 400);

      // 2. Second POST restarts child, unsets removed vars, and restores BAKED_VAR to base value
      const res2 = await fetch(`http://127.0.0.1:${hookPort}/run`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ env: { HATCH_ENV_ID: "pr-2" } }),
      });
      assert.equal(res2.status, 200);
      const body2 = await (await fetch(`http://127.0.0.1:${appPort}/`)).json();
      assert.equal(body2.FEATURE_X, null);
      assert.equal(body2.BAKED_VAR, "from-image");
      assert.equal(body2.HATCH_ENV_ID, "pr-2");
      assert.notEqual(body2.PID, body1.PID);

      // Sourcing the updated env file in an existing shell unsets FEATURE_X & TRICKY and restores BAKED_VAR
      const shellDump2 = JSON.parse(
        (
          await execFileAsync("/bin/sh", [
            "-c",
            `export FEATURE_X=stale TRICKY=stale BAKED_VAR=overridden; . ${JSON.stringify(envFile)} && ${JSON.stringify(process.execPath)} -e 'console.log(JSON.stringify({ FEATURE_X: process.env.FEATURE_X ?? null, BAKED_VAR: process.env.BAKED_VAR ?? null, TRICKY: process.env.TRICKY ?? null, HATCH_ENV_ID: process.env.HATCH_ENV_ID ?? null }))'`,
          ])
        ).stdout
      );
      assert.deepEqual(shellDump2, {
        FEATURE_X: null,
        BAKED_VAR: "from-image",
        TRICKY: null,
        HATCH_ENV_ID: "pr-2",
      });

      // 3. Failing release command returns 500 and does not start the app
      const resFail = await fetch(`http://127.0.0.1:${hookPort}/run`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ env: { FAIL_MIGRATION: "1" } }),
      });
      assert.equal(resFail.status, 500);
      const failJson = await resFail.json();
      assert.equal(failJson.ok, false);
      assert.match(failJson.error, /Release command failed/);

      // Clean shutdown via SIGTERM
      const exited = new Promise((resolveExit) => proc.once("exit", (code) => resolveExit(code)));
      proc.kill("SIGTERM");
      assert.equal(await exited, 0);
      assert.match(await readFile(envFile, "utf8"), /export FAIL_MIGRATION='1'/);
    }
  );

  test(`${rt.name}: exits wrapper when running child crashes unexpectedly`, { skip: rt.skip }, async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "hatch-run-hook-crash-"));
    t.after(() => rm(dir, { recursive: true, force: true }));

    const childScript = join(dir, "crasher.mjs");
    await writeFile(
      childScript,
      `
import http from "node:http";
const port = Number(process.env.HATCH_APP_PORT);
const srv = http.createServer((req, res) => {
  if (req.url === "/crash") {
    res.writeHead(200);
    res.end("crashing", () => process.exit(42));
    return;
  }
  res.writeHead(200);
  res.end("ok");
});
srv.listen(port, "127.0.0.1");
`
    );

    const hookPort = await freePort();
    const appPort = await freePort();

    const proc = spawn(rt.cmd, [...rt.baseArgs, "--", process.execPath, childScript], {
      env: {
        ...process.env,
        ...rt.extraEnv,
        HATCH_HOOK_HOST: "127.0.0.1",
        HATCH_HOOK_PORT: String(hookPort),
        HATCH_APP_HOST: "127.0.0.1",
        HATCH_APP_PORT: String(appPort),
        HATCH_ENV_FILE: "none",
        HATCH_READY_TIMEOUT_MS: "5000",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    t.after(() => {
      if (proc.exitCode === null && proc.signalCode === null) {
        proc.kill("SIGTERM");
      }
    });

    await waitForListener(proc);

    const res = await fetch(`http://127.0.0.1:${hookPort}/aws/lambda-microvms/runtime/v1/run`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ microvmId: "mvm-crash" }),
    });
    assert.equal(res.status, 200);

    const wrapperExit = new Promise((resolveExit) => proc.once("exit", (code) => resolveExit(code)));
    await fetch(`http://127.0.0.1:${appPort}/crash`).catch(() => {});
    assert.equal(await wrapperExit, 42);
  });
}
