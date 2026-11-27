import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { verifyCiSecret } from "./access.ts";
import { createAdminApp, ENV_ID_REGEX, previewUrl, type AdminDeps } from "./admin.ts";
import { CleanupIncompleteError, envState, ImageDeletedDuringCleanupError } from "./environments.ts";

const API_ACTIONS = new Set(["register", "destroy", "status"]);

interface RegisterImagePayload {
  /** MicroVM image ARN or ID (`imageId` is accepted as a compatibility alias). */
  imageIdentifier?: unknown;
  imageId?: unknown;
  imageVersion?: unknown;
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
    if (typeof payload !== "object" || payload === null || Array.isArray(payload)) {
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

    try {
      await environments.register(envId, imageIdentifier, imageVersion || undefined);
    } catch (err) {
      if (err instanceof ImageDeletedDuringCleanupError) {
        return c.json({ ok: false, envId, error: err.message }, 409);
      }
      throw err;
    }
    return c.json({ ok: true, envId, imageIdentifier });
  });

  app.delete("/api/envs/:envId/destroy", async (c) => {
    const envId = c.req.param("envId");
    try {
      await environments.destroy(envId);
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
