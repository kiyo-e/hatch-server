import test from "node:test";
import assert from "node:assert/strict";
import { AwsMicroVmClient } from "../src/microvm.ts";

const BASE = "https://lambda.ap-northeast-1.amazonaws.com/2025-09-09";

/** Stub the AWS endpoint: records every signed request and answers from `respond`. */
function setup(t, respond) {
  const requests = [];
  let credentials = { accessKeyId: "AKIAFIRST", secretAccessKey: "secret-1", sessionToken: "session-1" };
  let resolved = 0;
  t.mock.method(globalThis, "fetch", async (input, init) => {
    const req = new Request(input, init);
    const body = await req.text();
    const entry = { method: req.method, url: req.url, headers: req.headers, body: body ? JSON.parse(body) : undefined };
    requests.push(entry);
    return respond(entry);
  });
  const client = new AwsMicroVmClient({
    region: "ap-northeast-1",
    credentials: async () => {
      resolved++;
      return credentials;
    },
  });
  return {
    client,
    requests,
    rotate: (next) => (credentials = next),
    resolved: () => resolved,
  };
}

const RUN_PARAMS = {
  imageIdentifier: "arn:aws:lambda:ap-northeast-1:123456789012:microvm-image:preview-pr-1",
  maxIdleDurationSeconds: 300,
  autoResumeEnabled: true,
  suspendedDurationSeconds: 28800,
};

test("RunMicrovm: signs a POST /microvms with the idle policy and only the optional fields that are set", async (t) => {
  const w = setup(t, () => Response.json({ microvmId: "mvm-1", endpoint: "abc.lambda-microvm.ap-northeast-1.on.aws", state: "PENDING" }));

  const result = await w.client.runMicroVm(RUN_PARAMS);
  assert.deepEqual(result, {
    microvmId: "mvm-1",
    endpointUrl: "https://abc.lambda-microvm.ap-northeast-1.on.aws",
    state: "PENDING",
  });

  const [req] = w.requests;
  assert.deepEqual([req.method, req.url], ["POST", `${BASE}/microvms`]);
  assert.deepEqual(req.body, {
    imageIdentifier: RUN_PARAMS.imageIdentifier,
    idlePolicy: { maxIdleDurationSeconds: 300, autoResumeEnabled: true, suspendedDurationSeconds: 28800 },
    maximumDurationInSeconds: 28800,
  });
  // SigV4 for the "lambda" service in the configured region, including the session token of a role.
  assert.match(req.headers.get("authorization"), /^AWS4-HMAC-SHA256 Credential=AKIAFIRST\/\d{8}\/ap-northeast-1\/lambda\/aws4_request/);
  assert.equal(req.headers.get("x-amz-security-token"), "session-1");

  assert.equal("runHookPayload" in w.requests[0].body, false);

  await w.client.runMicroVm({
    ...RUN_PARAMS,
    imageVersion: "3",
    executionRoleArn: "arn:aws:iam::123456789012:role/preview",
    egressNetworkConnectors: ["arn:connector"],
    clientToken: "token-1",
    maximumDurationInSeconds: 3600,
    runHookPayload: '{"env":{"FOO":"bar"}}',
  });
  assert.deepEqual(
    { ...w.requests[1].body, idlePolicy: undefined, imageIdentifier: undefined },
    {
      imageVersion: "3",
      executionRoleArn: "arn:aws:iam::123456789012:role/preview",
      egressNetworkConnectors: ["arn:connector"],
      clientToken: "token-1",
      maximumDurationInSeconds: 3600,
      runHookPayload: '{"env":{"FOO":"bar"}}',
      idlePolicy: undefined,
      imageIdentifier: undefined,
    }
  );
});

test("RunMicrovm: shell access names the HTTP and the shell ingress connector of the Region", async (t) => {
  const w = setup(t, () => Response.json({ microvmId: "mvm-1", endpoint: "abc.lambda-microvm.ap-northeast-1.on.aws", state: "PENDING" }));

  // Naming SHELL_INGRESS alone would replace the default, HTTP_INGRESS.
  await w.client.runMicroVm({ ...RUN_PARAMS, shellIngress: true });
  assert.deepEqual(w.requests[0].body.ingressNetworkConnectors, [
    "arn:aws:lambda:ap-northeast-1:aws:network-connector:aws-network-connector:HTTP_INGRESS",
    "arn:aws:lambda:ap-northeast-1:aws:network-connector:aws-network-connector:SHELL_INGRESS",
  ]);

  // Left to the AWS default otherwise.
  await w.client.runMicroVm({ ...RUN_PARAMS, shellIngress: false });
  assert.equal("ingressNetworkConnectors" in w.requests[1].body, false);
});

test("RunMicrovm: reports failures and incomplete responses", async (t) => {
  let response = () => new Response("ServiceQuotaExceededException", { status: 402 });
  const w = setup(t, () => response());
  await assert.rejects(w.client.runMicroVm(RUN_PARAMS), /RunMicrovm failed \(402\): ServiceQuotaExceededException/);

  response = () => Response.json({ microvmId: "mvm-1" });
  await assert.rejects(w.client.runMicroVm(RUN_PARAMS), /incomplete response/);
});

test("CreateMicrovmAuthToken: requests a token for one port and clamps the lifetime to 1-60 minutes", async (t) => {
  const w = setup(t, () => Response.json({ authToken: { "X-aws-proxy-auth": "jwe-token" } }));

  assert.deepEqual(await w.client.createMicroVmAuthToken({ microvmId: "mvm/1", expirationInMinutes: 15, allowedPort: 8080 }), {
    token: "jwe-token",
    expirationInMinutes: 15,
  });
  assert.deepEqual([w.requests[0].method, w.requests[0].url], ["POST", `${BASE}/microvms/mvm%2F1/auth-token`]);
  assert.deepEqual(w.requests[0].body, { allowedPorts: [{ port: 8080 }], expirationInMinutes: 15 });

  assert.equal((await w.client.createMicroVmAuthToken({ microvmId: "m", expirationInMinutes: 600, allowedPort: 1 })).expirationInMinutes, 60);
  assert.equal((await w.client.createMicroVmAuthToken({ microvmId: "m", expirationInMinutes: 0, allowedPort: 1 })).expirationInMinutes, 1);
});

test("CreateMicrovmAuthToken: accepts a lower-case header name and rejects a response without a token", async (t) => {
  let body = { authToken: { "x-aws-proxy-auth": "jwe-lower" } };
  const w = setup(t, () => Response.json(body));
  assert.equal((await w.client.createMicroVmAuthToken({ microvmId: "m", expirationInMinutes: 15, allowedPort: 1 })).token, "jwe-lower");

  body = { authToken: {} };
  await assert.rejects(w.client.createMicroVmAuthToken({ microvmId: "m", expirationInMinutes: 15, allowedPort: 1 }), /missing X-aws-proxy-auth/);
});

test("GetMicrovm: maps 404 to NOT_FOUND and other failures to UNKNOWN", async (t) => {
  let response = () => Response.json({ state: "SUSPENDED" });
  const w = setup(t, () => response());
  assert.equal(await w.client.getMicroVmState("mvm-1"), "SUSPENDED");
  assert.deepEqual([w.requests[0].method, w.requests[0].url], ["GET", `${BASE}/microvms/mvm-1`]);

  response = () => new Response("", { status: 404 });
  assert.equal(await w.client.getMicroVmState("mvm-1"), "NOT_FOUND");
  response = () => new Response("AccessDenied", { status: 403 });
  assert.equal(await w.client.getMicroVmState("mvm-1"), "UNKNOWN");
  response = () => Response.json({});
  assert.equal(await w.client.getMicroVmState("mvm-1"), "UNKNOWN");
});

test("Terminate and DeleteImage: treat 404 as already gone and surface other failures", async (t) => {
  let response = () => new Response(null, { status: 204 });
  const w = setup(t, () => response());
  const image = "arn:aws:lambda:ap-northeast-1:123456789012:microvm-image:preview-pr-1";

  await w.client.terminateMicroVm("mvm-1");
  await w.client.deleteMicroVmImage(image);
  assert.deepEqual(w.requests.map((r) => [r.method, r.url]), [
    ["DELETE", `${BASE}/microvms/mvm-1`],
    ["DELETE", `${BASE}/microvm-images/${encodeURIComponent(image)}`],
  ]);

  response = () => new Response("", { status: 404 });
  await w.client.terminateMicroVm("mvm-1");
  await w.client.deleteMicroVmImage(image);

  response = () => new Response("Cannot delete microvm image with running microvms.", { status: 400 });
  await assert.rejects(w.client.terminateMicroVm("mvm-1"), /TerminateMicrovm failed \(400\)/);
  await assert.rejects(w.client.deleteMicroVmImage(image), /DeleteMicrovmImage failed \(400\): Cannot delete/);
});

test("credentials are resolved for every call, so rotated role credentials are picked up", async (t) => {
  const w = setup(t, () => Response.json({ state: "RUNNING" }));

  await w.client.getMicroVmState("mvm-1");
  await w.client.getMicroVmState("mvm-1");
  w.rotate({ accessKeyId: "AKIASECOND", secretAccessKey: "secret-2" });
  await w.client.getMicroVmState("mvm-1");

  assert.equal(w.resolved(), 3);
  assert.match(w.requests[1].headers.get("authorization"), /Credential=AKIAFIRST\//);
  assert.match(w.requests[2].headers.get("authorization"), /Credential=AKIASECOND\//);
  // Static keys carry no session token.
  assert.equal(w.requests[2].headers.get("x-amz-security-token"), null);
});

test("an endpoint override sends every call there instead of to AWS (e.g. a local AWS Emulator)", async (t) => {
  const requests = [];
  t.mock.method(globalThis, "fetch", async (input, init) => {
    const req = new Request(input, init);
    requests.push(req);
    return Response.json({ state: "RUNNING" });
  });
  const client = new AwsMicroVmClient({
    region: "ap-northeast-1",
    endpointUrl: "https://127.0.0.1:9297",
    credentials: async () => ({ accessKeyId: "AKIAEMULATOR", secretAccessKey: "secret" }),
  });

  await client.getMicroVmState("mvm-1");
  assert.equal(requests[0].url, "https://127.0.0.1:9297/2025-09-09/microvms/mvm-1");
  // Still signed for the Lambda service in the configured region.
  assert.match(requests[0].headers.get("authorization"), /\/ap-northeast-1\/lambda\/aws4_request/);
});

test("a failing credential provider fails the call without sending a request", async (t) => {
  const requests = [];
  t.mock.method(globalThis, "fetch", async (input) => {
    requests.push(input);
    return Response.json({});
  });
  const client = new AwsMicroVmClient({
    region: "ap-northeast-1",
    credentials: async () => {
      throw new Error("Your session has expired. Please reauthenticate.");
    },
  });
  await assert.rejects(client.runMicroVm(RUN_PARAMS), /session has expired/);
  assert.equal(requests.length, 0);
});
