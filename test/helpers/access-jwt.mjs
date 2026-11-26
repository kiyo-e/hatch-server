import assert from "node:assert/strict";

export const TEAM = "team.cloudflareaccess.com";
export const AUD = "aud-1234567890";

const b64u = (v) => Buffer.from(v).toString("base64url");
export const nowSec = () => Math.floor(Date.now() / 1000);

export async function makeKey(kid) {
  const kp = await crypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
    true,
    ["sign", "verify"]
  );
  const jwk = await crypto.subtle.exportKey("jwk", kp.publicKey);
  return { kid, kp, jwk: { kid, kty: "RSA", alg: "RS256", n: jwk.n, e: jwk.e } };
}

export async function sign(key, claims = {}, header = {}) {
  const payload = { aud: [AUD], iss: `https://${TEAM}`, exp: nowSec() + 300, ...claims };
  const h = b64u(JSON.stringify({ alg: "RS256", kid: key.kid, ...header }));
  const p = b64u(JSON.stringify(payload));
  const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key.kp.privateKey, new TextEncoder().encode(`${h}.${p}`));
  return `${h}.${p}.${b64u(sig)}`;
}

/**
 * Answer requests for the Cloudflare Access JWKS from a fake endpoint (other requests are untouched).
 * `jwks.keys` is what the endpoint publishes; `jwks.failNext` makes the next fetch fail once.
 */
export function installJwksEndpoint() {
  const jwks = { keys: [], fetches: 0, failNext: false };
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    // Everything else (e.g. requests proxied to a local test upstream) goes out for real.
    if (url.hostname !== TEAM) return realFetch(input, init);
    assert.equal(url.toString(), `https://${TEAM}/cdn-cgi/access/certs`);
    jwks.fetches++;
    if (jwks.failNext) {
      jwks.failNext = false;
      return new Response("unavailable", { status: 503 });
    }
    return Response.json({ keys: jwks.keys.map((k) => k.jwk) });
  };
  return jwks;
}
