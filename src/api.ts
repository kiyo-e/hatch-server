import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { verifyCiSecret } from "./access.ts";
import { createAdminApp, ENV_ID_REGEX, previewUrl, type AdminDeps } from "./admin.ts";
import {
  CleanupIncompleteError,
  ConfigPayloadTooLargeError,
  ConfigValidationError,
  ENV_VAR_KEY_REGEX,
  envState,
  ImageDeletedDuringCleanupError,
  MAX_RUN_HOOK_PAYLOAD_BYTES,
} from "./environments.ts";
import type { EnvMetadata } from "./store.ts";

const API_ACTIONS = new Set(["register", "destroy", "status", "restart", "config"]);

const METADATA_LIMITS: Record<keyof EnvMetadata, number> = {
  title: 256,
  branch: 256,
  commitSha: 64,
  sourceUrl: 512,
  author: 128,
};

interface RegisterImagePayload {
  /** MicroVM image ARN or ID (`imageId` is accepted as a compatibility alias). */
  imageIdentifier?: unknown;
  imageId?: unknown;
  imageVersion?: unknown;
  metadata?: unknown;
  config?: unknown;
  secrets?: unknown;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseMetadata(raw: unknown): { ok: true; value: EnvMetadata | undefined } | { ok: false; error: string } {
  if (raw === undefined) return { ok: true, value: undefined };
  if (!isPlainObject(raw)) {
    return { ok: false, error: "metadata must be an object" };
  }

  const metadata: EnvMetadata = {};
  for (const [key, val] of Object.entries(raw)) {
    if (!(key in METADATA_LIMITS)) {
      return { ok: false, error: `Unknown metadata field: ${key}` };
    }
    if (typeof val !== "string") {
      return { ok: false, error: `metadata.${key} must be a string` };
    }
    const trimmed = val.trim();
    if (!trimmed) continue;
    const maxLen = METADATA_LIMITS[key as keyof EnvMetadata];
    if (trimmed.length > maxLen) {
      return { ok: false, error: `metadata.${key} exceeds ${maxLen} characters` };
    }
    if (key === "sourceUrl") {
      let parsed: URL;
      try {
        parsed = new URL(trimmed);
      } catch {
        return { ok: false, error: "metadata.sourceUrl must be a valid http:// or https:// URL" };
      }
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        return { ok: false, error: "metadata.sourceUrl must use http:// or https://" };
      }
    }
    metadata[key as keyof EnvMetadata] = trimmed;
  }

  return { ok: true, value: Object.keys(metadata).length > 0 ? metadata : undefined };
}

/** One map of Config Vars from a request body; `field` names it in error messages. Absent stays undefined. */
function parseConfigMap(
  raw: unknown,
  allowNull: false,
  field: string
): { ok: true; value: Record<string, string> | undefined } | { ok: false; error: string };
function parseConfigMap(
  raw: unknown,
  allowNull: true,
  field: string
): { ok: true; value: Record<string, string | null> | undefined } | { ok: false; error: string };
function parseConfigMap(
  raw: unknown,
  allowNull: boolean,
  field: string
): { ok: true; value: Record<string, string | null> | undefined } | { ok: false; error: string } {
  if (raw === undefined) {
    return { ok: true, value: undefined };
  }
  if (!isPlainObject(raw)) {
    return { ok: false, error: `${field} must be an object` };
  }

  const result: Record<string, string | null> = {};
  for (const [key, val] of Object.entries(raw)) {
    if (!ENV_VAR_KEY_REGEX.test(key)) {
      return { ok: false, error: `Invalid config variable key: ${key}` };
    }
    if (val === null && allowNull) {
      result[key] = null;
      continue;
    }
    if (typeof val !== "string") {
      return {
        ok: false,
        error: allowNull
          ? `Config variable ${key} must be a string or null`
          : `Config variable ${key} must be a string`,
      };
    }
    if (val.includes("\0")) {
      return { ok: false, error: `Config variable ${key} must not contain NUL bytes` };
    }
    if (val.length > MAX_RUN_HOOK_PAYLOAD_BYTES) {
      return {
        ok: false,
        error: `Config variable ${key} exceeds ${MAX_RUN_HOOK_PAYLOAD_BYTES} characters`,
      };
    }
    result[key] = val;
  }
  return { ok: true, value: result };
}

/**
 * Everything served on API_HOSTNAME: the Admin UI (/admin) and the Management API used by CI
 * (/api/envs, /api/envs/:envId/*).
 */
export function createApiApp(deps: AdminDeps): Hono {
  const { config, environments } = deps;
  const app = new Hono();

  app.get("/healthz", (c) => c.text("ok"));
  app.route("/admin", createAdminApp(deps));

  // Require the CI secret for everything else before route matching, so paths cannot be enumerated.
  app.use("*", async (c, next) => {
    if (c.req.path === "/admin" || c.req.path.startsWith("/admin/")) return next();
    if (!verifyCiSecret((name) => c.req.header(name), config.ciWebhookSecret)) {
      return c.json({ error: "Unauthorized" }, 401);
    }
    await next();
  });

  /** Registered environments with their recorded state (destroyed and destroying ones are excluded). */
  app.get("/api/envs", async (c) => {
    const envs = (await environments.list()).flatMap((status) => {
      const state = envState(status);
      if (state === "destroying") return [];
      return [
        {
          envId: status.envId,
          state,
          url: previewUrl(c.req.url, status.envId, config.previewBaseDomain),
          imageIdentifier: status.imageIdentifier,
          imageVersion: status.imageVersion,
          microvmId: status.microvmId,
          ...(status.metadata ? { metadata: status.metadata } : {}),
          ...(status.configKeys ? { configKeys: status.configKeys } : {}),
          registeredAt: status.registeredAt,
          updatedAt: status.updatedAt,
          createdAt: status.createdAt,
          expiresAt: status.expiresAt,
          zombieAt: status.zombieAt,
          cleanupPending: status.cleanupPending,
        },
      ];
    });
    return c.json({ envs });
  });

  app.use("/api/envs/:envId/:action", async (c, next) => {
    if (!ENV_ID_REGEX.test(c.req.param("envId")) || !API_ACTIONS.has(c.req.param("action"))) {
      return c.json({ error: "Not Found" }, 404);
    }
    await next();
  });

  app.post("/api/envs/:envId/register", async (c) => {
    const envId = c.req.param("envId");
    let payload: RegisterImagePayload;
    try {
      payload = await c.req.json<RegisterImagePayload>();
    } catch {
      return c.json({ error: "Invalid JSON body" }, 400);
    }
    if (!isPlainObject(payload)) {
      return c.json({ error: "JSON body must be an object" }, 400);
    }

    const imageIdentifier = payload.imageIdentifier ?? payload.imageId;
    if (!imageIdentifier || typeof imageIdentifier !== "string" || imageIdentifier.length > 256) {
      return c.json({ error: "imageIdentifier (or imageId) is required" }, 400);
    }
    const { imageVersion } = payload;
    if (imageVersion !== undefined && (typeof imageVersion !== "string" || imageVersion.length > 64)) {
      return c.json({ error: "imageVersion must be a string" }, 400);
    }

    const parsedMetadata = parseMetadata(payload.metadata);
    if (!parsedMetadata.ok) {
      return c.json({ error: parsedMetadata.error }, 400);
    }

    const parsedConfig = parseConfigMap(payload.config, false, "config");
    if (!parsedConfig.ok) {
      return c.json({ error: parsedConfig.error }, 400);
    }
    const parsedSecrets = parseConfigMap(payload.secrets, false, "secrets");
    if (!parsedSecrets.ok) {
      return c.json({ error: parsedSecrets.error }, 400);
    }

    try {
      await environments.register(envId, imageIdentifier, imageVersion || undefined, {
        metadata: parsedMetadata.value,
        configVars: parsedConfig.value,
        secretVars: parsedSecrets.value,
      });
    } catch (err) {
      if (err instanceof ConfigValidationError || err instanceof ConfigPayloadTooLargeError) {
        return c.json({ error: err.message }, 400);
      }
      if (err instanceof ImageDeletedDuringCleanupError) {
        return c.json({ ok: false, envId, error: err.message }, 409);
      }
      throw err;
    }
    return c.json({ ok: true, envId, imageIdentifier });
  });

  app.post("/api/envs/:envId/restart", async (c) => {
    const envId = c.req.param("envId");
    const restarted = await environments.restart(envId);
    if (!restarted) {
      return c.json({ error: "Environment is not registered" }, 404);
    }
    return c.json({ ok: true, envId });
  });

  app.get("/api/envs/:envId/config", async (c) => {
    const envId = c.req.param("envId");
    // Readable vars with their values; secrets by name only.
    const view = await environments.getConfig(envId);
    if (!view) {
      return c.json({ error: "Environment is not registered" }, 404);
    }
    return c.json({ envId, vars: view.vars, secrets: view.secrets });
  });

  app.patch("/api/envs/:envId/config", async (c) => {
    const envId = c.req.param("envId");
    let payload: { vars?: unknown; secrets?: unknown };
    try {
      payload = await c.req.json<{ vars?: unknown; secrets?: unknown }>();
    } catch {
      return c.json({ error: "Invalid JSON body" }, 400);
    }
    if (!isPlainObject(payload)) {
      return c.json({ error: "JSON body must be an object" }, 400);
    }

    const parsedVars = parseConfigMap(payload.vars, true, "vars");
    if (!parsedVars.ok) {
      return c.json({ error: parsedVars.error }, 400);
    }
    const parsedSecrets = parseConfigMap(payload.secrets, true, "secrets");
    if (!parsedSecrets.ok) {
      return c.json({ error: parsedSecrets.error }, 400);
    }
    if (!parsedVars.value && !parsedSecrets.value) {
      return c.json({ error: "vars or secrets must be an object" }, 400);
    }

    try {
      const updated = await environments.patchConfig(envId, { vars: parsedVars.value, secrets: parsedSecrets.value });
      if (!updated) {
        return c.json({ error: "Environment is not registered" }, 404);
      }
      return c.json({ ok: true, envId, vars: updated.vars, secrets: updated.secrets });
    } catch (err) {
      if (err instanceof ConfigValidationError || err instanceof ConfigPayloadTooLargeError) {
        return c.json({ error: err.message }, 400);
      }
      throw err;
    }
  });

  app.delete("/api/envs/:envId/destroy", async (c) => {
    const envId = c.req.param("envId");
    const notifyParam = c.req.query("notify");
    let notifyWebhook: boolean | undefined;
    if (notifyParam === "true") {
      notifyWebhook = true;
    } else if (notifyParam === "false") {
      notifyWebhook = false;
    } else if (notifyParam !== undefined) {
      return c.json({ error: "notify query parameter must be 'true' or 'false'" }, 400);
    }

    try {
      await environments.destroy(envId, { reason: "api", notifyWebhook });
    } catch (err) {
      // 502 tells CI that AWS resources are still left; they are retried automatically.
      if (err instanceof CleanupIncompleteError) {
        return c.json({ ok: false, envId, error: err.message, cleanupPending: err.pending }, 502);
      }
      throw err;
    }
    return c.json({ ok: true, envId });
  });

  app.get("/api/envs/:envId/status", async (c) => c.json(await environments.status(c.req.param("envId"))));

  app.all("/api/envs/:envId/:action", (c) => c.json({ error: "Method Not Allowed" }, 405));
  app.notFound((c) => c.json({ error: "Not Found" }, 404));
  app.onError((err, c) => {
    if (err instanceof HTTPException) return err.getResponse();
    console.error(`[api] ${c.req.method} ${c.req.path} failed:`, err);
    return c.json({ error: "Internal Server Error" }, 500);
  });

  return app;
}
