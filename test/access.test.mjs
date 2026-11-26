import test from "node:test";
import assert from "node:assert/strict";
import { AUD, TEAM, installJwksEndpoint, makeKey, nowSec, sign } from "./helpers/access-jwt.mjs";
import { AccessVerifier, timingSafeEqual, verifyCiSecret } from "../src/access.ts";

const jwks = installJwksEndpoint();
const k1 = await makeKey("k1");
const k2 = await makeKey("k2");
jwks.keys = [k1];

const headers = (map) => (name) => map[name.toLowerCase()];
const withToken = (token) => headers(token ? { "cf-access-jwt-assertion": token } : {});
const previewVerifier = () => new AccessVerifier({ teamDomain: TEAM, previewAud: AUD });

test("accepts valid Access JWT from header or cookie", async () => {
  const access = previewVerifier();
  assert.deepEqual(await access.verifyPreview(withToken(await sign(k1))), { ok: true });
  const cookie = headers({ cookie: `foo=bar; CF_Authorization=${await sign(k1)}` });
  assert.deepEqual(await access.verifyPreview(cookie), { ok: true });
});

test("rejects invalid, expired, or forged tokens", async () => {
  const access = previewVerifier();
  const status = async (token) => (await access.verifyPreview(withToken(token))).status;
  assert.equal(await status(null), 401);
  assert.equal(await status("a.b"), 401);
  assert.equal(await status(await sign(k1, { exp: nowSec() - 1 })), 401);
  assert.equal(await status(await sign(k1, { aud: ["other"] })), 403);
  assert.equal(await status(await sign(k1, { iss: "https://evil.cloudflareaccess.com" })), 401);
  assert.equal(await status(await sign(k1, {}, { alg: "HS256" })), 401);
  // Sign with k2 while spoofing kid=k1
  assert.equal(await status(await sign(k2, {}, { kid: "k1" })), 401);
});

test("matches string aud exactly without substring matching", async () => {
  const access = previewVerifier();
  assert.deepEqual(await access.verifyPreview(withToken(await sign(k1, { aud: AUD }))), { ok: true });
  assert.equal((await access.verifyPreview(withToken(await sign(k1, { aud: `x-${AUD}-x` })))).status, 403);
});

test("refreshes JWKS once across concurrent requests on key rotation", async () => {
  const access = previewVerifier();
  jwks.keys = [k1];
  await access.verifyPreview(withToken(await sign(k1)));
  jwks.keys = [k1, k2];
  const before = jwks.fetches;
  const tokens = await Promise.all(Array.from({ length: 5 }, () => sign(k2)));
  const results = await Promise.all(tokens.map((t) => access.verifyPreview(withToken(t))));
  assert.deepEqual(results, Array(5).fill({ ok: true }));
  assert.equal(jwks.fetches, before + 1);
});

test("rate-limits forced JWKS refreshes for unknown kids", async () => {
  const access = previewVerifier();
  await access.verifyPreview(withToken(await sign(k1)));
  const before = jwks.fetches;
  const unknown = await makeKey("unknown");
  for (let i = 0; i < 5; i++) {
    assert.equal((await access.verifyPreview(withToken(await sign(unknown)))).status, 401);
  }
  assert.equal(jwks.fetches, before + 1);
});

test("allows retry on next request if forced JWKS refresh fails", async () => {
  const access = previewVerifier();
  jwks.keys = [k1];
  await access.verifyPreview(withToken(await sign(k1)));
  const k0 = await makeKey("k0");
  jwks.keys = [k1, k0];
  jwks.failNext = true;
  assert.equal((await access.verifyPreview(withToken(await sign(k0)))).status, 401);
  assert.deepEqual(await access.verifyPreview(withToken(await sign(k0))), { ok: true });
});

test("previews are open when CF_ACCESS_AUD is unset and fail closed (500) when it is set without the team domain", async () => {
  assert.deepEqual(await new AccessVerifier({}).verifyPreview(withToken(null)), { ok: true });
  // The team domain alone is used for the Admin UI and must not lock out unprotected previews.
  assert.deepEqual(await new AccessVerifier({ teamDomain: TEAM }).verifyPreview(withToken(null)), { ok: true });
  assert.equal((await new AccessVerifier({ previewAud: AUD }).verifyPreview(withToken("garbage"))).status, 500);
});

test("Admin UI is disabled without Access config except on localhost, and uses its own audience", async () => {
  const open = new AccessVerifier({});
  assert.equal((await open.verifyAdmin(withToken(null), "api.preview.example.com")).status, 503);
  assert.deepEqual(await open.verifyAdmin(withToken(null), "api.localhost"), { ok: true });
  assert.deepEqual(await open.verifyAdmin(withToken(null), "localhost"), { ok: true });

  // Preview Access config alone does not enable /admin.
  const previewOnly = new AccessVerifier({ teamDomain: TEAM, previewAud: AUD });
  assert.equal((await previewOnly.verifyAdmin(withToken(await sign(k1)), "api.preview.example.com")).status, 503);

  jwks.keys = [k1];
  const admin = new AccessVerifier({ teamDomain: TEAM, adminAud: "admin-aud" });
  // Once configured, a JWT is required even on localhost, and a preview-audience token is not enough.
  assert.equal((await admin.verifyAdmin(withToken(null), "api.localhost")).status, 401);
  assert.equal((await admin.verifyAdmin(withToken(await sign(k1)), "api.preview.example.com")).status, 403);
  assert.deepEqual(
    await admin.verifyAdmin(withToken(await sign(k1, { aud: ["admin-aud"] })), "api.preview.example.com"),
    { ok: true }
  );
});

test("constant-time string comparison handles matches, mismatches, and length differences", () => {
  assert.equal(timingSafeEqual("super-secret", "super-secret"), true);
  assert.equal(timingSafeEqual("super-secret", "super-secrex"), false);
  assert.equal(timingSafeEqual("short", "longer-secret"), false);
  assert.equal(timingSafeEqual("longer-secret", "short"), false);
  assert.equal(timingSafeEqual("secret", "secret-and-more"), false);
  assert.equal(timingSafeEqual("", ""), true);
});

test("CI secret must be present and match", () => {
  assert.equal(verifyCiSecret(headers({ "x-ci-secret": "s3cret" }), "s3cret"), true);
  assert.equal(verifyCiSecret(headers({ "x-ci-secret": "wrong" }), "s3cret"), false);
  assert.equal(verifyCiSecret(headers({}), "s3cret"), false);
  assert.equal(verifyCiSecret(headers({ "x-ci-secret": "" }), ""), false);
});
