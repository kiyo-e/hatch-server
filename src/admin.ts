import { Hono } from "hono";
import { csrf } from "hono/csrf";
import { html, raw } from "hono/html";
import type { HtmlEscapedString } from "hono/utils/html";
import type { AccessVerifier } from "./access.ts";
import { publicScheme, type Config } from "./config.ts";
import { CleanupIncompleteError, envState, type Environments, type EnvState, type EnvStatus } from "./environments.ts";

type Markup = HtmlEscapedString | Promise<HtmlEscapedString>;

export const ENV_ID_REGEX = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

export interface AdminDeps {
  config: Config;
  environments: Environments;
  access: AccessVerifier;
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

const EMPTY = html`<span class="empty-value">-</span>`;

function formatTime(value?: string): Markup | string {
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
      }
      @media (prefers-color-scheme: dark) {
        :root {
          --bg: #0f172a; --fg: #e2e8f0; --muted: #94a3b8; --card: #1e293b; --line: #334155;
          --accent: #60a5fa; --ok: #4ade80; --info: #93c5fd; --warn: #fbbf24; --danger: #f87171;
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
      button.danger { background: var(--danger); color: #fff; border: 0; border-radius: 8px; padding: 8px 14px; font-size: 0.9rem; cursor: pointer; }
      .actions { display: flex; gap: 12px; align-items: center; flex-wrap: wrap; }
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
              <tr><th>Environment</th><th>Status</th><th class="wide-only">Image</th><th>MicroVM Expires</th><th class="wide-only">Last Registered</th><th>Pending Cleanup</th><th></th></tr>
            </thead>
            <tbody>
              ${rows.map((status) => {
                const pending = status.cleanupPending;
                const pendingCount = pending ? pending.microvmIds.length + pending.imageIdentifiers.length : 0;
                return html`<tr>
                  <td><a href="/admin/envs/${status.envId}">${status.envId}</a></td>
                  <td>${stateBadge(status)}</td>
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

function detailPage(status: EnvStatus, requestUrl: string, config: Config): Markup {
  const { envId } = status;
  const pending = status.cleanupPending;
  const image = imageOf(status);
  const url = previewUrl(requestUrl, envId, config.previewBaseDomain);
  const body = html`<h1>${envId}</h1>
    <dl>
      <dt>Status</dt><dd>${stateBadge(status)}</dd>
      <dt>Preview</dt><dd>${status.registered
        ? html`<a href="${url}" target="_blank" rel="noopener">${url}</a>`
        : EMPTY}</dd>
      <dt>Image</dt><dd>${codeOrEmpty(image)}${!status.registered && image ? html` <span class="muted">(waiting to be deleted)</span>` : ""}</dd>
      <dt>Image Version</dt><dd>${status.registered ? (status.imageVersion ?? "latest") : EMPTY}</dd>
      <dt>MicroVM</dt><dd>${codeOrEmpty(status.microvmId)}</dd>
      <dt>MicroVM Started</dt><dd>${formatTime(status.createdAt)}</dd>
      <dt>MicroVM Expires</dt><dd>${formatTime(status.expiresAt)}</dd>
      <dt>Auto-destroy</dt><dd>${formatTime(status.zombieAt)}</dd>
      <dt>Pending Cleanup</dt><dd>${pending
        ? html`MicroVM: ${codeOrEmpty(pending.microvmIds.join(", "))}<br />Image: ${codeOrEmpty(pending.imageIdentifiers.join(", "))}
            <div class="muted">Failed deletions are retried automatically (next attempt: ${formatTime(status.cleanupRetryAt)}).</div>`
        : EMPTY}</dd>
    </dl>
    <div class="actions">
      <form method="post" action="/admin/envs/${envId}/destroy"
        onsubmit="return confirm('Destroy ${raw(envId)}? This will terminate the MicroVM and delete its image.')">
        <button type="submit" class="danger">${status.registered ? "Destroy" : "Retry Destroy"}</button>
      </form>
      <a href="/admin">Back to list</a>
    </div>`;
  return layout(`${envId} - hatch Admin`, body);
}

/** Admin UI mounted under /admin on API_HOSTNAME. */
export function createAdminApp({ config, environments, access }: AdminDeps): Hono {
  const app = new Hono();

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
    return c.html(detailPage(status, c.req.url, config));
  });

  app.post("/envs/:envId/destroy", async (c) => {
    const envId = c.req.param("envId");
    if (!ENV_ID_REGEX.test(envId)) return c.notFound();
    const back = (notice: string) => c.redirect(`/admin?notice=${encodeURIComponent(notice)}`, 303);

    try {
      await environments.destroy(envId);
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
