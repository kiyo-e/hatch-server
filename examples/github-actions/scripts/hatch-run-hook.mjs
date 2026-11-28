#!/usr/bin/env node
/**
 * Example AWS Lambda MicroVMs `/run` lifecycle hook wrapper.
 *
 * AWS Lambda MicroVMs invokes `POST /run` with `runHookPayload` (e.g. `{"env":{"HATCH_ENV_ID":"pr-1",...}}`)
 * before routing traffic to the application. This helper merges `payload.env` into the child
 * process environment, starts (or restarts) the target command, waits until its TCP port is
 * accepting connections, and replies `200 OK`.
 *
 * Usage:
 *   node hatch-run-hook.mjs -- bin/rails server -b 0.0.0.0 -p 8080
 *
 * Environment variables:
 *   HATCH_HOOK_HOST         Hook listener host (default: 127.0.0.1)
 *   HATCH_HOOK_PORT         Hook listener port (default: 9000)
 *   HATCH_APP_HOST          Application host to poll for readiness (default: 127.0.0.1)
 *   HATCH_APP_PORT          Application port to poll (default: APP_TARGET_PORT || PORT || 8080)
 *   HATCH_READY_TIMEOUT_MS  Readiness timeout in milliseconds (default: 30000)
 */
import { spawn } from "node:child_process";
import http from "node:http";
import net from "node:net";

const rawArgs = process.argv.slice(2);
const cmdArgs = rawArgs[0] === "--" ? rawArgs.slice(1) : rawArgs;
if (cmdArgs.length === 0) {
  console.error("Usage: hatch-run-hook.mjs -- <command> [args...]");
  process.exit(2);
}

const [command, ...args] = cmdArgs;
const hookHost = process.env.HATCH_HOOK_HOST || "127.0.0.1";
const hookPort = Number.parseInt(process.env.HATCH_HOOK_PORT ?? "9000", 10);
const appHost = process.env.HATCH_APP_HOST || "127.0.0.1";
const appPort = Number.parseInt(
  process.env.HATCH_APP_PORT || process.env.APP_TARGET_PORT || process.env.PORT || "8080",
  10
);
const readyTimeoutMs = Number.parseInt(process.env.HATCH_READY_TIMEOUT_MS ?? "30000", 10);

let child = null;
let starting = Promise.resolve();

function stopChild(current) {
  if (!current || current.exitCode !== null || current.signalCode !== null) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    const force = setTimeout(() => {
      try {
        current.kill("SIGKILL");
      } catch {}
    }, 5000);
    current.once("exit", () => {
      clearTimeout(force);
      resolve();
    });
    try {
      current.kill("SIGTERM");
    } catch {
      clearTimeout(force);
      resolve();
    }
  });
}

function canConnect(host, port) {
  return new Promise((resolve) => {
    const socket = net.connect({ host, port });
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("error", () => {
      socket.destroy();
      resolve(false);
    });
  });
}

async function waitForReady(proc, host, port, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (proc.exitCode !== null || proc.signalCode !== null) {
      throw new Error(`Child process exited before port ${port} became ready (code=${proc.exitCode}, signal=${proc.signalCode})`);
    }
    if (await canConnect(host, port)) {
      return;
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`Timed out waiting for ${host}:${port} after ${timeoutMs}ms`);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      if (!raw) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch (err) {
        reject(err);
      }
    });
    req.on("error", reject);
  });
}

async function startWithEnv(overrides) {
  await stopChild(child);
  const env = { ...process.env };
  for (const [key, value] of Object.entries(overrides)) {
    if (typeof value === "string") {
      env[key] = value;
    }
  }

  const proc = spawn(command, args, { env, stdio: "inherit" });
  child = proc;
  proc.once("exit", () => {
    if (child === proc) child = null;
  });

  await waitForReady(proc, appHost, appPort, readyTimeoutMs);
}

const server = http.createServer(async (req, res) => {
  const path = (req.url || "/").split("?")[0];
  if (path === "/ready") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
    return;
  }
  if (path !== "/run") {
    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "Not Found" }));
    return;
  }
  if (req.method !== "POST") {
    res.writeHead(405, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "Method Not Allowed" }));
    return;
  }

  let body;
  try {
    body = await readJsonBody(req);
  } catch {
    res.writeHead(400, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "Invalid JSON body" }));
    return;
  }

  const envVars = body && typeof body === "object" && !Array.isArray(body) && body.env && typeof body.env === "object" && !Array.isArray(body.env)
    ? body.env
    : {};

  const run = starting.then(() => startWithEnv(envVars));
  starting = run.catch(() => {});

  try {
    await run;
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
  } catch (err) {
    console.error("[hatch-run-hook] failed to start app:", err);
    res.writeHead(500, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: false, error: err instanceof Error ? err.message : String(err) }));
  }
});

server.listen(hookPort, hookHost, () => {
  const addr = server.address();
  const actualPort = typeof addr === "object" && addr ? addr.port : hookPort;
  console.log(`[hatch-run-hook] listening on http://${hookHost}:${actualPort}/run`);
});

let shuttingDown = false;
async function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  await new Promise((resolve) => server.close(() => resolve()));
  await stopChild(child);
  process.exit(0);
}

process.on("SIGTERM", () => void shutdown());
process.on("SIGINT", () => void shutdown());
