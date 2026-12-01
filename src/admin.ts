import { Hono } from "hono";
import { csrf } from "hono/csrf";
import { html, raw } from "hono/html";
import type { HtmlEscapedString } from "hono/utils/html";
import type { AccessVerifier } from "./access.ts";
import { publicScheme, type Config } from "./config.ts";
import {
  CleanupIncompleteError,
  type ConfigPatch,
  ConfigPayloadTooLargeError,
  type ConfigView,
  ConfigValidationError,
  ENV_VAR_KEY_REGEX,
  envState,
  MAX_RUN_HOOK_PAYLOAD_BYTES,
  type Environments,
  type EnvState,
  type EnvStatus,
} from "./environments.ts";
import { cloudWatchConsoleUrl, logGroupForImage, type LogEvent, type LogsClient } from "./logs.ts";

type Markup = HtmlEscapedString | Promise<HtmlEscapedString>;

export const ENV_ID_REGEX = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

export interface AdminDeps {
  config: Config;
  environments: Environments;
  access: AccessVerifier;
  logs?: LogsClient;
}

/** URL browsers use to open a preview (http with the local port on *.localhost, https elsewhere). */
export function previewUrl(requestUrl: string, envId: string, previewBaseDomain: string): string {
  const url = new URL(requestUrl);
  const scheme = publicScheme(url.hostname);
  return `${scheme}://${envId}.${previewBaseDomain}${scheme === "http" && url.port ? `:${url.port}` : ""}/`;
}

/** Origin browsers send for a page on this host (the server itself only ever sees plain HTTP). */
function publicOrigin(requestUrl: string): string {
  const url = new URL(requestUrl);
  return `${publicScheme(url.hostname)}://${url.host}`;
}

function safeHttpUrl(url?: string): string | undefined {
  if (!url) return undefined;
  try {
    const parsed = new URL(url);
    return parsed.protocol === "http:" || parsed.protocol === "https:" ? url : undefined;
  } catch {
    return undefined;
  }
}

const EMPTY = html`<span class="empty-value">-</span>`;

function formatTime(value?: string | number): Markup | string {
  if (value === undefined) return EMPTY;
  const date = new Date(value);
  return Number.isNaN(date.getTime())
    ? EMPTY
    : `${date.toISOString().replace("T", " ").slice(0, 19)} UTC`;
}

function codeOrEmpty(value?: string): Markup {
  return value ? html`<code>${value}</code>` : EMPTY;
}

function shortImage(identifier?: string): Markup {
  if (!identifier) return EMPTY;
  return html`<code title="${identifier}">${identifier.split(":").pop() ?? identifier}</code>`;
}

function branchCommitCell(status: EnvStatus): Markup {
  const meta = status.metadata;
  const branch = meta?.branch;
  const shortSha = meta?.commitSha ? meta.commitSha.slice(0, 7) : undefined;
  if (!branch && !shortSha) return EMPTY;
  const href = safeHttpUrl(meta?.sourceUrl);
  const label = branch && shortSha ? `${branch} @ ${shortSha}` : branch ?? shortSha!;
  return href
    ? html`<a href="${href}" target="_blank" rel="noopener">${label}</a>`
    : html`<span>${label}</span>`;
}

const BADGES: Record<EnvState, Markup> = {
  destroying: html`<span class="badge warn">Destroying</span>`,
  booting: html`<span class="badge info">Booting</span>`,
  running: html`<span class="badge ok">Running</span>`,
  idle: html`<span class="badge">Idle</span>`,
};

function stateBadge(status: EnvStatus): Markup {
  return BADGES[envState(status)];
}

/** The image an environment runs, or the one still waiting to be deleted after a destroy. */
function imageOf(status: EnvStatus): string | undefined {
  return status.imageIdentifier ?? status.cleanupPending?.imageIdentifiers[0];
}

function layout(title: string, body: Markup, notice?: string): Markup {
  return html`<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>${title}</title>
    <style>
      :root {
        color-scheme: light dark;
        --bg: #f8fafc; --fg: #0f172a; --muted: #64748b; --card: #ffffff; --line: #e2e8f0;
        --accent: #2563eb; --ok: #15803d; --info: #1d4ed8; --warn: #b45309; --danger: #b91c1c;
        --code-bg: #f1f5f9;
      }
      @media (prefers-color-scheme: dark) {
        :root {
          --bg: #0f172a; --fg: #e2e8f0; --muted: #94a3b8; --card: #1e293b; --line: #334155;
          --accent: #60a5fa; --ok: #4ade80; --info: #93c5fd; --warn: #fbbf24; --danger: #f87171;
          --code-bg: #0f172a;
        }
      }
      * { box-sizing: border-box; }
      body { margin: 0; background: var(--bg); color: var(--fg);
        font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; }
      header { border-bottom: 1px solid var(--line); background: var(--card); }
      header .inner { max-width: 1100px; margin: 0 auto; padding: 14px 16px; display: flex; gap: 12px; align-items: baseline; }
      header a { color: inherit; text-decoration: none; font-weight: 700; }
      header span { color: var(--muted); font-size: 0.85rem; }
      main { max-width: 1100px; margin: 0 auto; padding: 16px; }
      h1 { font-size: 1.25rem; margin: 0 0 16px; }
      h2 { font-size: 1.05rem; margin: 24px 0 8px; }
      .notice { padding: 10px 14px; border-radius: 8px; background: var(--card); border: 1px solid var(--line); margin-bottom: 16px; }
      .table-wrap { overflow-x: auto; background: var(--card); border: 1px solid var(--line); border-radius: 10px; }
      table { width: 100%; border-collapse: collapse; font-size: 0.9rem; }
      th, td { padding: 10px 12px; text-align: left; border-bottom: 1px solid var(--line); white-space: nowrap; }
      th { color: var(--muted); font-weight: 600; font-size: 0.8rem; }
      tr:last-child td { border-bottom: none; }
      a { color: var(--accent); }
      code { font-size: 0.85em; }
      .badge { display: inline-block; padding: 2px 8px; border-radius: 999px; font-size: 0.8rem; border: 1px solid currentColor; color: var(--muted); }
      .badge.ok { color: var(--ok); } .badge.info { color: var(--info); } .badge.warn { color: var(--warn); }
      .empty { padding: 24px; color: var(--muted); text-align: center; }
      .empty-value { color: var(--muted); }
      .muted { color: var(--muted); font-size: 0.85rem; }
      dl { display: grid; grid-template-columns: max-content 1fr; gap: 8px 16px; background: var(--card);
        border: 1px solid var(--line); border-radius: 10px; padding: 16px; margin: 0 0 16px; }
      dt { color: var(--muted); } dd { margin: 0; overflow-wrap: anywhere; }
      button { font: inherit; }
      button.danger { background: var(--danger); color: #fff; border: 0; border-radius: 8px; padding: 8px 14px; font-size: 0.9rem; cursor: pointer; }
      button.secondary { background: var(--card); color: var(--fg); border: 1px solid var(--line); border-radius: 8px; padding: 8px 14px; font-size: 0.9rem; cursor: pointer; }
      button.small { padding: 4px 10px; font-size: 0.8rem; }
      .actions { display: flex; gap: 12px; align-items: center; flex-wrap: wrap; }
      .panel { background: var(--card); border: 1px solid var(--line); border-radius: 10px; padding: 16px; margin-bottom: 16px; }
      .config-form { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; margin-top: 12px; }
      .config-form input { background: var(--bg); color: var(--fg); border: 1px solid var(--line); border-radius: 8px; padding: 8px 10px; font: inherit; font-size: 0.9rem; }
      details { margin-top: 12px; }
      summary { cursor: pointer; color: var(--accent); font-size: 0.9rem; }
      pre.logs { background: var(--code-bg); border: 1px solid var(--line); border-radius: 10px; padding: 14px; overflow-x: auto; font-size: 0.82rem; line-height: 1.45; white-space: pre-wrap; word-break: break-word; }
      @media (max-width: 640px) {
        .wide-only { display: none; }
        th, td { padding: 10px 8px; }
        dl { grid-template-columns: 1fr; gap: 2px 0; }
        dd { margin-bottom: 10px; }
        dd code { overflow-wrap: anywhere; }
      }
    </style>
  </head>
  <body>
    <header><div class="inner"><a href="/admin">hatch</a><span>Preview Environment Manager</span></div></header>
    <main>
      ${notice ? html`<p class="notice" role="status">${notice}</p>` : ""}
      ${body}
    </main>
  </body>
</html>`;
}

function listPage(rows: EnvStatus[], requestUrl: string, config: Config, notice?: string): Markup {
  const body = html`<h1>Environments (${rows.length})</h1>
    <div class="table-wrap">
      ${rows.length === 0
        ? html`<p class="empty">No registered environments.</p>`
        : html`<table>
            <thead>
              <tr><th>Environment</th><th>Status</th><th class="wide-only">Branch / Commit</th><th class="wide-only">Image</th><th>MicroVM Expires</th><th class="wide-only">Last Registered</th><th>Pending Cleanup</th><th></th></tr>
            </thead>
            <tbody>
              ${rows.map((status) => {
                const pending = status.cleanupPending;
                const pendingCount = pending
                  ? pending.microvmIds.length + pending.imageIdentifiers.length + (pending.webhooks ?? 0)
                  : 0;
                return html`<tr>
                  <td><a href="/admin/envs/${status.envId}">${status.envId}</a></td>
                  <td>${stateBadge(status)}</td>
                  <td class="wide-only">${branchCommitCell(status)}</td>
                  <td class="wide-only">${shortImage(imageOf(status))}</td>
                  <td>${formatTime(status.expiresAt)}</td>
                  <td class="wide-only">${formatTime(status.updatedAt)}</td>
                  <td>${pendingCount > 0 ? html`<span class="badge warn">${pendingCount}</span>` : EMPTY}</td>
                  <td>${status.registered ? html`<a href="${previewUrl(requestUrl, status.envId, config.previewBaseDomain)}" target="_blank" rel="noopener">Open</a>` : ""}</td>
                </tr>`;
              })}
            </tbody>
          </table>`}
    </div>`;
  return layout("hatch Admin", body, notice);
}

function detailPage(
  status: EnvStatus,
  requestUrl: string,
  config: Config,
  options: { config: ConfigView; logsEnabled: boolean; notice?: string }
): Markup {
  const { envId } = status;
  const pending = status.cleanupPending;
  const image = imageOf(status);
  const url = previewUrl(requestUrl, envId, config.previewBaseDomain);
  const meta = status.metadata;
  const safeSourceUrl = safeHttpUrl(meta?.sourceUrl);
  const logGroup = image ? logGroupForImage(image, config.aws.logGroupPrefix) : undefined;
  const cwUrl = logGroup ? cloudWatchConsoleUrl(config.aws.region, logGroup, status.microvmId) : undefined;
  // Readable vars carry their value; a secret has none to show.
  const configRows: { key: string; value?: string }[] = [
    ...Object.entries(options.config.vars).map(([key, value]) => ({ key, value })),
    ...options.config.secrets.map((key) => ({ key })),
  ].sort((a, b) => a.key.localeCompare(b.key));

  const body = html`<h1>${envId}</h1>
    <dl>
      <dt>Status</dt><dd>${stateBadge(status)}</dd>
      <dt>Preview</dt><dd>${status.registered
        ? html`<a href="${url}" target="_blank" rel="noopener">${url}</a>`
        : EMPTY}</dd>
      ${meta?.title ? html`<dt>Title</dt><dd>${meta.title}</dd>` : ""}
      ${meta?.branch ? html`<dt>Branch</dt><dd><code>${meta.branch}</code></dd>` : ""}
      ${meta?.commitSha ? html`<dt>Commit</dt><dd><code>${meta.commitSha}</code></dd>` : ""}
      ${safeSourceUrl ? html`<dt>Source</dt><dd><a href="${safeSourceUrl}" target="_blank" rel="noopener">${safeSourceUrl}</a></dd>` : ""}
      ${meta?.author ? html`<dt>Author</dt><dd>${meta.author}</dd>` : ""}
      <dt>Image</dt><dd>${codeOrEmpty(image)}${!status.registered && image ? html` <span class="muted">(waiting to be deleted)</span>` : ""}</dd>
      <dt>Image Version</dt><dd>${status.registered ? (status.imageVersion ?? "latest") : EMPTY}</dd>
      <dt>MicroVM</dt><dd>${codeOrEmpty(status.microvmId)}</dd>
      ${cwUrl
        ? html`<dt>Logs</dt><dd><a href="${cwUrl}" target="_blank" rel="noopener">CloudWatch Console</a>${options.logsEnabled
            ? html` · <a href="/admin/envs/${envId}/logs">View Recent Logs</a>`
            : ""}</dd>`
        : ""}
      <dt>MicroVM Started</dt><dd>${formatTime(status.createdAt)}</dd>
      <dt>MicroVM Expires</dt><dd>${formatTime(status.expiresAt)}</dd>
      <dt>Auto-destroy</dt><dd>${formatTime(status.zombieAt)}</dd>
      <dt>Pending Cleanup</dt><dd>${pending
        ? html`MicroVM: ${codeOrEmpty(pending.microvmIds.join(", "))}<br />Image: ${codeOrEmpty(pending.imageIdentifiers.join(", "))}${pending.webhooks
            ? html`<br />Webhook: ${pending.webhooks}`
            : ""}
            <div class="muted">Failed deletions are retried automatically (next attempt: ${formatTime(status.cleanupRetryAt)}).</div>`
        : EMPTY}</dd>
    </dl>
    <div class="actions">
      ${status.registered
        ? html`<form method="post" action="/admin/envs/${envId}/restart"
            onsubmit="return confirm('Restart MicroVM for ${raw(envId)}? The running MicroVM will be terminated.')">
            <button type="submit" class="secondary">Restart MicroVM</button>
          </form>`
        : ""}
      <form method="post" action="/admin/envs/${envId}/destroy"
        onsubmit="return confirm('Destroy ${raw(envId)}? This will terminate the MicroVM and delete its image.')">
        <button type="submit" class="danger">${status.registered ? "Destroy" : "Retry Destroy"}</button>
      </form>
      <a href="/admin">Back to list</a>
    </div>
    ${status.registered
      ? html`<h2>Config Vars</h2>
        <div class="panel">
          <div class="muted">Config Vars (along with <code>HATCH_ENV_ID</code> and <code>HATCH_PREVIEW_URL</code>) are injected via <code>runHookPayload</code> on every boot—applying to the app and shell sessions without rebuilding the image—and changing them restarts any running MicroVM.</div>
          <div class="muted" style="margin-top: 6px;">A sensitive value is write-only: it can be replaced or removed here, but not read back.</div>
          ${configRows.length > 0
            ? html`<div class="table-wrap" style="margin-top: 10px;">
                <table>
                  <thead><tr><th>Key</th><th>Value</th><th>Replace</th><th></th></tr></thead>
                  <tbody>
                    ${configRows.map(({ key, value }) => html`<tr>
                      <td><code>${key}</code></td>
                      <td>${value === undefined ? html`<span class="muted">sensitive (hidden)</span>` : html`<code>${value}</code>`}</td>
                      <td>
                        <form class="config-form" style="margin-top: 0;" method="post" action="/admin/envs/${envId}/config">
                          <input type="hidden" name="key" value="${key}" />
                          ${value === undefined ? html`<input type="hidden" name="sensitive" value="1" />` : ""}
                          <input type="text" name="value" placeholder="new value" autocomplete="off" required />
                          <button type="submit" class="secondary small">Replace</button>
                        </form>
                      </td>
                      <td>
                        <form method="post" action="/admin/envs/${envId}/config">
                          <input type="hidden" name="unset" value="${key}" />
                          <button type="submit" class="secondary small">Remove</button>
                        </form>
                      </td>
                    </tr>`)}
                  </tbody>
                </table>
              </div>`
            : html`<p class="muted" style="margin: 10px 0 0;">No runtime config overrides set.</p>`}
          <form class="config-form" method="post" action="/admin/envs/${envId}/config">
            <input type="text" name="key" placeholder="FEATURE_FLAG" required />
            <input type="text" name="value" placeholder="true" autocomplete="off" />
            <label class="muted"><input type="checkbox" name="sensitive" value="1" checked /> Sensitive</label>
            <button type="submit" class="secondary">Set Variable</button>
          </form>
        </div>`
      : ""}`;
  return layout(`${envId} - hatch Admin`, body, options.notice);
}

function logsPage(
  envId: string,
  options: {
    logGroup: string;
    cwUrl: string;
    microvmId?: string;
    scope: "all" | "vm";
    events: LogEvent[];
    notice?: string;
  }
): Markup {
  const { logGroup, cwUrl, microvmId, scope, events, notice } = options;
  const formatted = events
    .map((event) => {
      const ts = new Date(event.timestamp).toISOString();
      const stream = event.logStreamName ? ` [${event.logStreamName}]` : "";
      return `${ts}${stream} ${event.message.replace(/\r?\n$/, "")}`;
    })
    .join("\n");

  const body = html`<h1>Logs: ${envId}</h1>
    <div class="panel">
      <div><strong>Log group:</strong> <code>${logGroup}</code></div>
      <div class="actions" style="margin-top: 10px;">
        <a href="${cwUrl}" target="_blank" rel="noopener">Open in CloudWatch Console</a>
        ${microvmId
          ? scope === "vm"
            ? html`<a href="/admin/envs/${envId}/logs">All Streams</a> <strong>Current MicroVM (${microvmId})</strong>`
            : html`<strong>All Streams</strong> <a href="/admin/envs/${envId}/logs?scope=vm">Current MicroVM (${microvmId})</a>`
          : ""}
        <a href="/admin/envs/${envId}">Back to environment</a>
      </div>
    </div>
    ${events.length > 0
      ? html`<pre class="logs">${formatted}</pre>`
      : html`<p class="empty panel">No recent log events found.</p>`}`;
  return layout(`${envId} Logs - hatch Admin`, body, notice);
}

/** Admin UI mounted under /admin on API_HOSTNAME. */
export function createAdminApp({ config, environments, access, logs }: AdminDeps): Hono {
  const app = new Hono();
  const logsEnabled = Boolean(config.aws.adminLogsEnabled && logs);

  app.use("*", async (c, next) => {
    const result = await access.verifyAdmin((name) => c.req.header(name), new URL(c.req.url).hostname);
    if (!result.ok) return c.text(result.message, result.status);
    c.header("Cache-Control", "no-store");
    c.header("X-Frame-Options", "DENY");
    await next();
  });
  // TLS ends in front of this server, so compare against the origin the browser used, not http://.
  app.use("*", csrf({ origin: (origin, c) => origin === publicOrigin(c.req.url) }));

  app.get("/", async (c) => {
    return c.html(listPage(await environments.list(), c.req.url, config, c.req.query("notice")));
  });

  app.get("/envs/:envId", async (c) => {
    const envId = c.req.param("envId");
    if (!ENV_ID_REGEX.test(envId)) return c.notFound();
    const status = await environments.status(envId);
    if (!status.registered && !status.cleanupPending) {
      return c.redirect(`/admin?notice=${encodeURIComponent(`${envId} is not registered`)}`, 303);
    }
    const view = (status.registered ? await environments.getConfig(envId) : undefined) ?? { vars: {}, secrets: [] };
    return c.html(
      detailPage(status, c.req.url, config, {
        config: view,
        logsEnabled,
        notice: c.req.query("notice"),
      })
    );
  });

  app.get("/envs/:envId/logs", async (c) => {
    const envId = c.req.param("envId");
    if (!ENV_ID_REGEX.test(envId)) return c.notFound();
    if (!config.aws.adminLogsEnabled || !logs) {
      return c.text("Admin log viewer is not enabled", 404);
    }

    const status = await environments.status(envId);
    const image = imageOf(status);
    if (!image) {
      return c.redirect(`/admin?notice=${encodeURIComponent(`${envId} is not registered`)}`, 303);
    }

    const scope = c.req.query("scope") === "vm" && status.microvmId ? "vm" : "all";
    const filterMicrovmId = scope === "vm" ? status.microvmId : undefined;
    const logGroup = logGroupForImage(image, config.aws.logGroupPrefix);
    const cwUrl = cloudWatchConsoleUrl(config.aws.region, logGroup, status.microvmId);

    let events: LogEvent[] = [];
    let notice: string | undefined;
    try {
      events = await logs.fetchRecentLogs({ logGroup, microvmId: filterMicrovmId, limit: 200 });
    } catch (err) {
      console.error("[admin] logs fetch failed:", err);
      notice = "Could not load logs from CloudWatch Logs.";
    }

    return c.html(
      logsPage(envId, {
        logGroup,
        cwUrl,
        microvmId: status.microvmId,
        scope,
        events,
        notice,
      })
    );
  });

  app.post("/envs/:envId/restart", async (c) => {
    const envId = c.req.param("envId");
    if (!ENV_ID_REGEX.test(envId)) return c.notFound();
    const ok = await environments.restart(envId);
    if (!ok) {
      return c.redirect(`/admin?notice=${encodeURIComponent(`${envId} is not registered`)}`, 303);
    }
    return c.redirect(`/admin/envs/${envId}?notice=${encodeURIComponent(`Restarted ${envId}`)}`, 303);
  });

  app.post("/envs/:envId/config", async (c) => {
    const envId = c.req.param("envId");
    if (!ENV_ID_REGEX.test(envId)) return c.notFound();
    const backToDetail = (notice: string) =>
      c.redirect(`/admin/envs/${envId}?notice=${encodeURIComponent(notice)}`, 303);

    const body = await c.req.parseBody();
    let patch: ConfigPatch;
    let notice: string;

    if (typeof body.unset === "string" && body.unset.trim()) {
      const key = body.unset.trim();
      if (!ENV_VAR_KEY_REGEX.test(key)) {
        return backToDetail(`Invalid config variable key: ${key}`);
      }
      patch = { vars: { [key]: null } };
      notice = `Removed ${key}`;
    } else {
      const key = typeof body.key === "string" ? body.key.trim() : "";
      const value = typeof body.value === "string" ? body.value : "";
      if (!ENV_VAR_KEY_REGEX.test(key)) {
        return backToDetail(`Invalid config variable key: ${key || "(empty)"}`);
      }
      if (value.length > MAX_RUN_HOOK_PAYLOAD_BYTES) {
        return backToDetail(`Config variable ${key} exceeds ${MAX_RUN_HOOK_PAYLOAD_BYTES} characters`);
      }
      // The checkbox (or the hidden field of a sensitive row) decides the kind the value is stored as.
      patch = body.sensitive === "1" ? { secrets: { [key]: value } } : { vars: { [key]: value } };
      notice = `Updated ${key}`;
    }

    try {
      const updated = await environments.patchConfig(envId, patch);
      if (!updated) {
        return c.redirect(`/admin?notice=${encodeURIComponent(`${envId} is not registered`)}`, 303);
      }
    } catch (err) {
      if (err instanceof ConfigValidationError || err instanceof ConfigPayloadTooLargeError) {
        return backToDetail(err.message);
      }
      throw err;
    }

    return backToDetail(notice);
  });

  app.post("/envs/:envId/destroy", async (c) => {
    const envId = c.req.param("envId");
    if (!ENV_ID_REGEX.test(envId)) return c.notFound();
    const back = (notice: string) => c.redirect(`/admin?notice=${encodeURIComponent(notice)}`, 303);

    try {
      await environments.destroy(envId, { reason: "admin" });
    } catch (err) {
      // Only CleanupIncompleteError guarantees the failed resources were queued for automatic retry.
      console.error(`[admin] destroy ${envId} failed:`, err);
      return back(
        err instanceof CleanupIncompleteError
          ? `${envId} destroy is partially incomplete; remaining resources will be retried automatically`
          : `Failed to destroy ${envId}. Automatic retry is not scheduled; please try again`
      );
    }
    return back(`Destroyed ${envId}`);
  });

  return app;
}
