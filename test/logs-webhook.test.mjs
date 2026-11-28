import test from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { loadConfig } from "../src/config.ts";
import {
  CloudWatchLogsClient,
  cloudWatchConsoleUrl,
  imageNameFromIdentifier,
  logGroupForImage,
} from "../src/logs.ts";
import { HttpWebhookSender, signWebhookPayload } from "../src/webhook.ts";

// --- CloudWatch Logs helpers & client ---

test("log group and console URL helpers format image ARNs, prefixes, and stream filters", () => {
  const arn = "arn:aws:lambda:ap-northeast-1:123456789012:microvm-image:preview-pr-1";
  assert.equal(imageNameFromIdentifier(arn), "preview-pr-1");
  assert.equal(imageNameFromIdentifier("plain-image"), "plain-image");

  assert.equal(logGroupForImage(arn), "/aws/lambda-microvms/preview-pr-1");
  assert.equal(logGroupForImage("plain-image", "/custom/prefix/"), "/custom/prefix/plain-image");

  assert.equal(
    cloudWatchConsoleUrl("ap-northeast-1", "/aws/lambda-microvms/preview-pr-1"),
    "https://ap-northeast-1.console.aws.amazon.com/cloudwatch/home?region=ap-northeast-1#logsV2:log-groups/log-group/$252Faws$252Flambda-microvms$252Fpreview-pr-1"
  );
  assert.equal(
    cloudWatchConsoleUrl("ap-northeast-1", "/aws/lambda-microvms/preview-pr-1", "mvm-123"),
    "https://ap-northeast-1.console.aws.amazon.com/cloudwatch/home?region=ap-northeast-1#logsV2:log-groups/log-group/$252Faws$252Flambda-microvms$252Fpreview-pr-1$3FlogStreamNameFilter$3Dmvm-123"
  );
});

test("CloudWatchLogsClient: signs FilterLogEvents, filters by microvmId, and maps ResourceNotFoundException to []", async (t) => {
  const requests = [];
  // AWS returns newest events first when startFromHead is false
  let respond = () =>
    Response.json({
      events: [
        { timestamp: 1700000001000, message: "ready" },
        { timestamp: 1700000000000, message: "booting", logStreamName: "mvm-1/stdout" },
      ],
    });

  t.mock.method(globalThis, "fetch", async (input, init) => {
    const req = new Request(input, init);
    const body = JSON.parse(await req.text());
    requests.push({ method: req.method, url: req.url, headers: req.headers, body });
    return respond();
  });

  const client = new CloudWatchLogsClient({
    region: "ap-northeast-1",
    credentials: async () => ({
      accessKeyId: "AKIALOGS",
      secretAccessKey: "secret",
      sessionToken: "tok",
    }),
  });

  const events = await client.fetchRecentLogs({
    logGroup: "/aws/lambda-microvms/preview-pr-1",
    microvmId: "mvm-1",
    limit: 50,
    startTime: 1750000000000,
  });
  assert.deepEqual(events, [
    { timestamp: 1700000000000, message: "booting", logStreamName: "mvm-1/stdout" },
    { timestamp: 1700000001000, message: "ready" },
  ]);

  assert.equal(requests[0].method, "POST");
  assert.equal(requests[0].url, "https://logs.ap-northeast-1.amazonaws.com/");
  assert.equal(requests[0].headers.get("content-type"), "application/x-amz-json-1.1");
  assert.equal(requests[0].headers.get("x-amz-target"), "Logs_20140328.FilterLogEvents");
  assert.match(
    requests[0].headers.get("authorization"),
    /^AWS4-HMAC-SHA256 Credential=AKIALOGS\/\d{8}\/ap-northeast-1\/logs\/aws4_request/
  );
  assert.deepEqual(requests[0].body, {
    logGroupName: "/aws/lambda-microvms/preview-pr-1",
    interleaved: true,
    startFromHead: false,
    startTime: 1750000000000,
    limit: 50,
    logStreamNamePrefix: "mvm-1",
  });

  respond = () =>
    new Response(
      JSON.stringify({ __type: "ResourceNotFoundException", message: "The specified log group does not exist." }),
      { status: 400 }
    );
  assert.deepEqual(await client.fetchRecentLogs({ logGroup: "/aws/lambda-microvms/missing", limit: 999 }), []);
  assert.equal(requests[1].body.limit, 500);
  assert.equal(requests[1].body.startFromHead, false);
  assert.ok(requests[1].body.startTime >= Date.UTC(2024, 0, 1));
  assert.equal("logStreamNamePrefix" in requests[1].body, false);

  respond = () => new Response("AccessDeniedException", { status: 403 });
  await assert.rejects(
    client.fetchRecentLogs({ logGroup: "/aws/lambda-microvms/preview-pr-1" }),
    /FilterLogEvents failed \(403\): AccessDeniedException/
  );
});

// --- Webhook sender & config ---

test("HttpWebhookSender: signs payload with HMAC-SHA256 and throws on non-2xx or timeout", async (t) => {
  const requests = [];
  let respond = () => new Response(null, { status: 204 });

  t.mock.method(globalThis, "fetch", async (input, init) => {
    const req = new Request(input, init);
    const body = await req.text();
    requests.push({ method: req.method, url: req.url, headers: req.headers, body });
    return respond(req, init);
  });

  const payload = JSON.stringify({ event: "env.destroyed", envId: "pr-1", reason: "admin" });
  const sender = new HttpWebhookSender({ url: "https://hooks.example/destroy", secret: "wh-secret" });
  await sender.sendDestroyWebhook(payload);

  const [req] = requests;
  assert.equal(req.method, "POST");
  assert.equal(req.url, "https://hooks.example/destroy");
  assert.equal(req.headers.get("content-type"), "application/json");
  assert.equal(req.headers.get("x-hatch-event"), "env.destroyed");
  assert.equal(req.body, payload);

  const ts = Number(req.headers.get("x-hatch-timestamp"));
  assert.ok(Number.isInteger(ts) && ts > 0);
  const expectedSig = `sha256=${createHmac("sha256", "wh-secret").update(`${ts}.${payload}`).digest("hex")}`;
  assert.equal(req.headers.get("x-hatch-signature-256"), expectedSig);
  assert.equal(signWebhookPayload(payload, "wh-secret", ts), expectedSig);

  respond = () => new Response("upstream error", { status: 500 });
  await assert.rejects(sender.sendDestroyWebhook(payload), /Destroy webhook failed \(500\): upstream error/);

  const timeoutSender = new HttpWebhookSender({ url: "https://hooks.example/destroy", secret: "s", timeoutMs: 10 });
  respond = (_req, init) =>
    new Promise((_, reject) => {
      const keepAlive = setTimeout(() => reject(new Error("timeout did not abort")), 1000);
      init.signal.addEventListener(
        "abort",
        () => {
          clearTimeout(keepAlive);
          reject(init.signal.reason);
        },
        { once: true }
      );
    });
  await assert.rejects(timeoutSender.sendDestroyWebhook(payload), /TimeoutError|aborted/i);
});

test("loadConfig: parses logs settings and validates DESTROY_WEBHOOK_URL", () => {
  const base = {
    AWS_REGION: "ap-northeast-1",
    API_HOSTNAME: "api.preview.example.com",
    PREVIEW_BASE_DOMAIN: "preview.example.com",
    CI_WEBHOOK_SECRET: "ci-secret",
  };

  const defaults = loadConfig(base);
  assert.equal(defaults.aws.logsEndpointUrl, undefined);
  assert.equal(defaults.aws.logGroupPrefix, "/aws/lambda-microvms");
  assert.equal(defaults.aws.adminLogsEnabled, false);
  assert.equal(defaults.destroyWebhook, undefined);

  const configured = loadConfig({
    ...base,
    AWS_ENDPOINT_URL: "http://127.0.0.1:4566/",
    AWS_ENDPOINT_URL_LOGS: "http://127.0.0.1:4567/",
    AWS_LOG_GROUP_PREFIX: "/custom/logs/",
    ADMIN_LOGS_ENABLED: "true",
    DESTROY_WEBHOOK_URL: "https://ci.example.com/hatch-destroy",
  });
  assert.equal(configured.aws.logsEndpointUrl, "http://127.0.0.1:4567");
  assert.equal(configured.aws.logGroupPrefix, "/custom/logs");
  assert.equal(configured.aws.adminLogsEnabled, true);
  assert.deepEqual(configured.destroyWebhook, {
    url: "https://ci.example.com/hatch-destroy",
    secret: "ci-secret",
  });

  const separateSecret = loadConfig({
    ...base,
    DESTROY_WEBHOOK_URL: "http://localhost:9000/hook",
    DESTROY_WEBHOOK_SECRET: "hook-secret",
  });
  assert.equal(separateSecret.destroyWebhook.secret, "hook-secret");

  assert.throws(
    () => loadConfig({ ...base, DESTROY_WEBHOOK_URL: "not-a-url" }),
    /DESTROY_WEBHOOK_URL must be a valid/
  );
  assert.throws(
    () => loadConfig({ ...base, DESTROY_WEBHOOK_URL: "ftp://example.com/hook" }),
    /DESTROY_WEBHOOK_URL must use http:\/\/ or https:\/\//
  );
});
