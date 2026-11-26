import { timingSafeEqual as nodeTimingSafeEqual } from "node:crypto";
import { isLocalHostname, type Config } from "./config.ts";

/** Reads one request header by (case-insensitive) name. */
export type HeaderReader = (name: string) => string | undefined;

export type AccessResult = { ok: true } | { ok: false; status: 401 | 403 | 500 | 503; message: string };

/**
 * Constant-time string comparison to prevent timing attacks.
 */
export function timingSafeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  // Compare equal-length buffers so the comparison time does not depend on where they differ.
  const padded = Buffer.alloc(bufA.length);
  bufB.copy(padded);
  return nodeTimingSafeEqual(bufA, padded) && bufA.length === bufB.length;
}

/**
 * Verify the X-CI-Secret header from CI.
 */
export function verifyCiSecret(header: HeaderReader, secret: string): boolean {
  const provided = header("X-CI-Secret");
  if (!provided || !secret) {
    return false;
  }
  return timingSafeEqual(provided, secret);
}

interface JwkKey {
  kid: string;
  kty: string;
  alg?: string;
  n: string;
  e: string;
}

const JWKS_CACHE_TTL_MS = 10 * 60 * 1000;
// Minimum interval between forced JWKS refreshes on unknown kids to prevent cache-busting floods.
const JWKS_FORCE_REFRESH_MIN_INTERVAL_MS = 60 * 1000;

function extractCookie(cookieHeader: string | undefined, name: string): string | undefined {
  if (!cookieHeader) return undefined;
  for (const part of cookieHeader.split(";")) {
    const [k, ...rest] = part.trim().split("=");
    if (k === name) return rest.join("=");
  }
  return undefined;
}

function decodeJson<T>(segment: string): T {
  return JSON.parse(Buffer.from(segment, "base64url").toString("utf8")) as T;
}

/**
 * Verifies Cloudflare Access JWTs (CF-Access-Jwt-Assertion header or CF_Authorization cookie).
 *
 * Requests reach this server through Cloudflare, which authenticates the user and attaches the
 * JWT. Verifying it here means a request that bypasses Cloudflare is rejected as well.
 */
export class AccessVerifier {
  private readonly config: Config["access"];
  private jwksCache: { keys: JwkKey[]; fetchedAt: number } | null = null;
  private lastForcedRefreshAt = 0;
  private forcedRefresh: Promise<JwkKey[]> | null = null;

  constructor(config: Config["access"]) {
    this.config = config;
  }

  /**
   * Access to preview subdomains. Open when CF_ACCESS_AUD is unset (the team domain alone only
   * enables the Admin UI); fails closed when the AUD is set without a team domain.
   */
  verifyPreview(header: HeaderReader): Promise<AccessResult> {
    if (!this.config.previewAud) {
      return Promise.resolve({ ok: true });
    }
    return this.verify(header, this.config.previewAud);
  }

  /**
   * Access to the Admin UI. Disabled (503) until both the team domain and the admin AUD are set,
   * except on localhost / *.localhost for local development.
   */
  verifyAdmin(header: HeaderReader, hostname: string): Promise<AccessResult> {
    if (this.config.teamDomain && this.config.adminAud) {
      return this.verify(header, this.config.adminAud);
    }
    if (isLocalHostname(hostname)) {
      return Promise.resolve({ ok: true });
    }
    return Promise.resolve({
      ok: false,
      status: 503,
      message: "Admin UI is disabled. Set CF_ACCESS_TEAM_DOMAIN and CF_ACCESS_ADMIN_AUD to enable it.",
    });
  }

  private async verify(header: HeaderReader, audience: string): Promise<AccessResult> {
    const teamDomain = this.config.teamDomain;
    if (!teamDomain) {
      console.error("[access] CF_ACCESS_TEAM_DOMAIN must be set when an Access AUD is set");
      return { ok: false, status: 500, message: "Cloudflare Access verification is misconfigured" };
    }

    const token = header("CF-Access-Jwt-Assertion") ?? extractCookie(header("Cookie"), "CF_Authorization");
    if (!token) {
      return { ok: false, status: 401, message: "Missing Cloudflare Access token" };
    }

    const parts = token.split(".");
    if (parts.length !== 3) {
      return { ok: false, status: 401, message: "Malformed JWT" };
    }

    try {
      const jwtHeader = decodeJson<{ kid?: string; alg?: string }>(parts[0]);
      const payload = decodeJson<{ aud?: string[] | string; exp?: number; nbf?: number; iss?: string }>(parts[1]);

      if (jwtHeader.alg !== "RS256") {
        return { ok: false, status: 401, message: "Unsupported JWT algorithm" };
      }

      const nowSec = Math.floor(Date.now() / 1000);
      if (!payload.exp || payload.exp <= nowSec) {
        return { ok: false, status: 401, message: "Access token expired" };
      }
      if (payload.nbf && payload.nbf > nowSec + 60) {
        return { ok: false, status: 401, message: "Access token not yet valid" };
      }
      // aud can be a string or string[] per JWT spec; normalize to array for exact matching.
      const audiences = Array.isArray(payload.aud) ? payload.aud : payload.aud ? [payload.aud] : [];
      if (!audiences.includes(audience)) {
        return { ok: false, status: 403, message: "Invalid Access audience" };
      }
      if (payload.iss !== `https://${teamDomain}`) {
        return { ok: false, status: 401, message: "Invalid Access issuer" };
      }

      const jwk = await this.findJwk(teamDomain, jwtHeader.kid);
      if (!jwk) {
        return { ok: false, status: 401, message: "Unknown signing key" };
      }

      const cryptoKey = await crypto.subtle.importKey(
        "jwk",
        { kty: jwk.kty, n: jwk.n, e: jwk.e, alg: "RS256", ext: true },
        { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
        false,
        ["verify"]
      );
      const valid = await crypto.subtle.verify(
        "RSASSA-PKCS1-v1_5",
        cryptoKey,
        Buffer.from(parts[2], "base64url"),
        Buffer.from(`${parts[0]}.${parts[1]}`)
      );

      if (!valid) {
        return { ok: false, status: 401, message: "Invalid JWT signature" };
      }
      return { ok: true };
    } catch {
      return { ok: false, status: 401, message: "Failed to verify Access token" };
    }
  }

  private async fetchJwks(teamDomain: string, forceRefresh = false): Promise<JwkKey[]> {
    const now = Date.now();
    if (!forceRefresh && this.jwksCache && now - this.jwksCache.fetchedAt < JWKS_CACHE_TTL_MS) {
      return this.jwksCache.keys;
    }

    const res = await fetch(`https://${teamDomain}/cdn-cgi/access/certs`);
    if (!res.ok) {
      throw new Error(`Failed to fetch Cloudflare Access JWKS (${res.status})`);
    }
    const data = (await res.json()) as { keys?: JwkKey[] };
    this.jwksCache = { keys: data.keys ?? [], fetchedAt: now };
    return this.jwksCache.keys;
  }

  /**
   * Look up a JWK by kid, forcing a rate-limited JWKS refresh once if not found (handles key rotation).
   */
  private async findJwk(teamDomain: string, kid: string | undefined): Promise<JwkKey | undefined> {
    if (!kid) return undefined;
    const cached = await this.fetchJwks(teamDomain);
    const hit = cached.find((k) => k.kid === kid);
    if (hit) return hit;

    if (!this.forcedRefresh) {
      const now = Date.now();
      if (now - this.lastForcedRefreshAt < JWKS_FORCE_REFRESH_MIN_INTERVAL_MS) {
        return undefined;
      }
      const previousRefreshAt = this.lastForcedRefreshAt;
      this.lastForcedRefreshAt = now;
      const refresh: Promise<JwkKey[]> = this.fetchJwks(teamDomain, true)
        .catch((err: unknown) => {
          if (this.lastForcedRefreshAt === now) this.lastForcedRefreshAt = previousRefreshAt;
          throw err;
        })
        .finally(() => {
          if (this.forcedRefresh === refresh) this.forcedRefresh = null;
        });
      this.forcedRefresh = refresh;
    }
    const refreshed = await this.forcedRefresh;
    return refreshed.find((k) => k.kid === kid);
  }
}
