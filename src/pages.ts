function escapeHtml(input: string): string {
  return input
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function renderStatusPage(options: {
  title: string;
  envLabel: string;
  retryAfterSeconds: number;
  variant: "starting" | "failed";
  heading: string;
  lines: string[];
}): string {
  const safeLabel = escapeHtml(options.envLabel);
  const spinner =
    options.variant === "starting" ? `<div class="spinner" aria-hidden="true"></div>\n    ` : "";
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta http-equiv="refresh" content="${options.retryAfterSeconds}" />
  <title>${escapeHtml(options.title)} (${safeLabel})</title>
  <style>
    :root {
      color-scheme: light dark;
      --bg: #f1f5f9; --fg: #0f172a; --muted: #475569;
      --card: #ffffff; --line: #e2e8f0; --shadow: rgba(15, 23, 42, 0.08);
      --accent: #0284c7; --track: #e2e8f0; --label-bg: #f1f5f9; --label-fg: #0369a1;
      --failed-line: #fca5a5;
    }
    @media (prefers-color-scheme: dark) {
      :root {
        --bg: #0f172a; --fg: #f8fafc; --muted: #cbd5e1;
        --card: rgba(30, 41, 59, 0.85); --line: rgba(148, 163, 184, 0.25); --shadow: rgba(0, 0, 0, 0.35);
        --accent: #38bdf8; --track: rgba(148, 163, 184, 0.3); --label-bg: rgba(15, 23, 42, 0.8); --label-fg: #7dd3fc;
        --failed-line: rgba(248, 113, 113, 0.45);
      }
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      min-height: 100vh;
      padding: 24px 16px;
      display: grid;
      place-items: center;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      background: var(--bg);
      color: var(--fg);
    }
    .card {
      width: 100%;
      max-width: 420px;
      padding: 2rem 1.5rem;
      border-radius: 12px;
      background: var(--card);
      border: 1px solid var(--line);
      text-align: center;
      box-shadow: 0 20px 40px var(--shadow);
    }
    .card.failed { border-color: var(--failed-line); }
    .spinner {
      width: 36px;
      height: 36px;
      margin: 0 auto 1rem;
      border: 3px solid var(--track);
      border-top-color: var(--accent);
      border-radius: 50%;
      animation: spin 0.9s linear infinite;
    }
    @keyframes spin { to { transform: rotate(360deg); } }
    @media (prefers-reduced-motion: reduce) { .spinner { animation-duration: 2.5s; } }
    h1, p { word-break: auto-phrase; text-wrap: balance; }
    h1 { font-size: 1.125rem; margin: 0 0 0.5rem; line-height: 1.5; }
    p { font-size: 0.9rem; color: var(--muted); margin: 0; line-height: 1.6; }
    code {
      display: inline-block;
      max-width: 100%;
      margin-top: 0.75rem;
      padding: 0.2rem 0.5rem;
      border-radius: 6px;
      background: var(--label-bg);
      color: var(--label-fg);
      font-size: 0.8rem;
      overflow-wrap: anywhere;
    }
  </style>
</head>
<body>
  <main class="card ${options.variant}">
    ${spinner}<h1>${options.heading}</h1>
    ${options.lines.map((line) => `<p>${line}</p>`).join("\n    ")}
    <code>${safeLabel}</code>
  </main>
</body>
</html>`;
}

export interface Page {
  status: number;
  headers: Record<string, string>;
  body: string;
}

function htmlPage(status: number, retryAfterSeconds: number, body: string): Page {
  return {
    status,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "Retry-After": String(retryAfterSeconds),
    },
    body,
  };
}

/**
 * Lightweight auto-reloading page returned to browsers during MicroVM cold start.
 */
export function coldStartPage(envLabel: string, retryAfterSeconds: number): Page {
  return htmlPage(
    503,
    retryAfterSeconds,
    renderStatusPage({
      title: "Starting preview environment",
      envLabel,
      retryAfterSeconds,
      variant: "starting",
      heading: "Starting preview environment…",
      lines: ["Restoring MicroVM from snapshot.", `Reloading automatically in ${retryAfterSeconds} seconds.`],
    })
  );
}

/**
 * Error page returned to browsers when the preview cannot be served (never exposes AWS errors).
 */
export function bootFailedPage(envLabel: string, retryAfterSeconds: number): Page {
  return htmlPage(
    502,
    retryAfterSeconds,
    renderStatusPage({
      title: "Preview environment failed to start",
      envLabel,
      retryAfterSeconds,
      variant: "failed",
      heading: "Failed to start preview environment",
      lines: [`Retrying automatically in ${retryAfterSeconds} seconds.`, "If this persists, please contact an administrator."],
    })
  );
}

/** Plain-text counterpart of bootFailedPage for API clients, fetch/XHR and WebSockets. */
export function unavailablePage(retryAfterSeconds: number): Page {
  return {
    status: 502,
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      "Cache-Control": "no-store",
      "Retry-After": String(retryAfterSeconds),
    },
    body: "Preview environment is temporarily unavailable.",
  };
}

export function textPage(status: number, body: string): Page {
  return {
    status,
    headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" },
    body,
  };
}

/**
 * True for browser page navigations, which may be answered with a status page instead of the app.
 */
export function isBrowserNavigation(method: string, header: (name: string) => string | undefined): boolean {
  if (method !== "GET" && method !== "HEAD") {
    return false;
  }
  if (header("Upgrade")?.toLowerCase() === "websocket") {
    return false;
  }
  // Exclude fetch/XHR (e.g. Turbo, htmx) that include text/html in Accept; allow clients omitting Sec-Fetch-Mode.
  const fetchMode = header("Sec-Fetch-Mode");
  if (fetchMode && fetchMode !== "navigate") {
    return false;
  }
  return (header("Accept") ?? "").includes("text/html");
}
