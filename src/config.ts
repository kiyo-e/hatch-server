/**
 * Runtime configuration, read once from environment variables at startup.
 */
export interface Config {
  /** Address and port the HTTP server listens on. */
  host: string;
  port: number;
  /** SQLite database file (":memory:" keeps state in memory only). Not used when `databaseUrl` is set. */
  databasePath: string;
  /** PostgreSQL connection URL: keeps the state in that database instead of the SQLite file. */
  databaseUrl?: string;
  /** Hostname serving the Management API and Admin UI. */
  apiHostname: string;
  /** Previews are served at <envId>.<previewBaseDomain>. */
  previewBaseDomain: string;
  /** Shared secret checked against the X-CI-Secret header. */
  ciWebhookSecret: string;
  /** Return an auto-reloading page to browsers while a MicroVM boots. */
  coldStartLoadingPage: boolean;
  /** Idle environments are destroyed this long after their last registration. */
  zombieTtlMs: number;
  /** How often expired environments and failed cleanups are retried. */
  sweepIntervalMs: number;
  aws: {
    region: string;
    /** Send AWS API calls here instead of to AWS (e.g. a local AWS Emulator). */
    endpointUrl?: string;
    /** Port the application listens on inside the MicroVM. */
    targetPort: number;
    executionRoleArn?: string;
    egressNetworkConnectors: string[];
    /** Start MicroVMs with shell access (the SHELL_INGRESS connector), for debugging from the Lambda console. */
    shellIngress: boolean;
  };
  access: {
    /** Cloudflare Access team domain, e.g. your-team.cloudflareaccess.com. */
    teamDomain?: string;
    /** Access Application AUD protecting preview subdomains (previews are open when unset). */
    previewAud?: string;
    /** Access Application AUD protecting /admin (Admin UI is disabled when unset). */
    adminAud?: string;
  };
}

const DEFAULT_ZOMBIE_TTL_DAYS = 14;
const DEFAULT_SWEEP_INTERVAL_SECONDS = 60;

function positiveInt(value: string | undefined, fallback: number, max = Number.MAX_SAFE_INTEGER): number {
  const parsed = Number.parseInt(value ?? "", 10);
  return Number.isFinite(parsed) && parsed > 0 && parsed <= max ? parsed : fallback;
}

function optional(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

export function loadConfig(env: Record<string, string | undefined> = process.env): Config {
  const missing = ["AWS_REGION", "API_HOSTNAME", "PREVIEW_BASE_DOMAIN", "CI_WEBHOOK_SECRET"].filter(
    (name) => !optional(env[name])
  );
  if (missing.length > 0) {
    throw new Error(`Missing required environment variables: ${missing.join(", ")}`);
  }

  const databaseUrl = optional(env.DATABASE_URL);
  if (databaseUrl && !/^postgres(ql)?:\/\//i.test(databaseUrl)) {
    throw new Error("DATABASE_URL must be a postgres:// URL (leave it unset to use the SQLite file at DATABASE_PATH)");
  }

  return {
    host: optional(env.HOST) ?? "0.0.0.0",
    port: positiveInt(env.PORT, 8787, 65535),
    databasePath: optional(env.DATABASE_PATH) ?? "./data/hatch.db",
    databaseUrl,
    apiHostname: env.API_HOSTNAME!.trim().toLowerCase(),
    previewBaseDomain: env.PREVIEW_BASE_DOMAIN!.trim().toLowerCase(),
    ciWebhookSecret: env.CI_WEBHOOK_SECRET!,
    coldStartLoadingPage: (optional(env.COLD_START_LOADING_PAGE) ?? "true") === "true",
    zombieTtlMs: positiveInt(env.ZOMBIE_TTL_DAYS, DEFAULT_ZOMBIE_TTL_DAYS) * 24 * 60 * 60 * 1000,
    sweepIntervalMs: positiveInt(env.SWEEP_INTERVAL_SECONDS, DEFAULT_SWEEP_INTERVAL_SECONDS) * 1000,
    aws: {
      region: env.AWS_REGION!.trim(),
      // The same variables the AWS SDKs and CLI read; the service-specific one wins.
      endpointUrl: (optional(env.AWS_ENDPOINT_URL_LAMBDA) ?? optional(env.AWS_ENDPOINT_URL))?.replace(/\/+$/, ""),
      targetPort: positiveInt(env.APP_TARGET_PORT, 8080, 65535),
      executionRoleArn: optional(env.AWS_MICROVM_EXECUTION_ROLE_ARN),
      egressNetworkConnectors: (env.AWS_EGRESS_NETWORK_CONNECTORS ?? "")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean),
      shellIngress: optional(env.AWS_SHELL_INGRESS) === "true",
    },
    access: {
      teamDomain: optional(env.CF_ACCESS_TEAM_DOMAIN),
      previewAud: optional(env.CF_ACCESS_AUD),
      adminAud: optional(env.CF_ACCESS_ADMIN_AUD),
    },
  };
}

/** Local development hosts are served over plain HTTP; everything else sits behind a TLS-terminating proxy. */
export function isLocalHostname(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return host === "localhost" || host.endsWith(".localhost");
}

/** Scheme browsers use to reach a hostname (the server itself always listens on plain HTTP). */
export function publicScheme(hostname: string): "http" | "https" {
  return isLocalHostname(hostname) ? "http" : "https";
}
