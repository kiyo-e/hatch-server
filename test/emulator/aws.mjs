import { readFileSync } from "node:fs";
import { fromNodeProviderChain } from "@aws-sdk/credential-providers";
import { AwsClient } from "aws4fetch";

// Direct access to the (emulated) AWS account, for what happens outside hatch: building the
// MicroVM image CI would normally build, and looking at / interfering with MicroVMs behind hatch's back.

export const REGION = process.env.AWS_REGION ?? "ap-northeast-1";
export const ENDPOINT = (process.env.AWS_ENDPOINT_URL ?? "").replace(/\/+$/, "");

const credentials = fromNodeProviderChain();
async function signer(service, region = REGION) {
  return new AwsClient({ ...(await credentials()), region, service });
}

async function ok(label, response) {
  if (!response.ok) throw new Error(`${label} failed (${response.status}): ${await response.text()}`);
  return response;
}

async function microvmApi(method, path, body) {
  return (await signer("lambda")).fetch(`${ENDPOINT}/2025-09-09${path}`, {
    method,
    headers: body ? { "Content-Type": "application/json" } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
}

/**
 * Stage the guest program in S3 and build a MicroVM image from it, the way a CI pipeline would.
 * Resolves with the image ARN once the build has finished.
 */
export async function buildGuestImage(name) {
  const bucket = `${name}-artifacts`;
  const s3 = await signer("s3");
  await ok(
    "CreateBucket",
    await s3.fetch(`${ENDPOINT}/${bucket}`, {
      method: "PUT",
      body: `<CreateBucketConfiguration xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><LocationConstraint>${REGION}</LocationConstraint></CreateBucketConfiguration>`,
    })
  );
  await ok(
    "PutObject",
    await s3.fetch(`${ENDPOINT}/${bucket}/guest.js`, {
      method: "PUT",
      body: readFileSync(new URL("./guest.js", import.meta.url)),
    })
  );

  const trustPolicy = {
    Version: "2012-10-17",
    Statement: [{ Effect: "Allow", Principal: { Service: "lambda.amazonaws.com" }, Action: "sts:AssumeRole" }],
  };
  const iam = await signer("iam", "us-east-1");
  const role = await ok(
    "CreateRole",
    await iam.fetch(`${ENDPOINT}/`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        Action: "CreateRole",
        Version: "2010-05-08",
        RoleName: `${name}-build`,
        AssumeRolePolicyDocument: JSON.stringify(trustPolicy),
      }).toString(),
    })
  );
  const roleArn = (await role.text()).match(/<Arn>([^<]+)<\/Arn>/)[1];

  const created = await ok(
    "CreateMicrovmImage",
    await microvmApi("POST", "/microvm-images", {
      name,
      codeArtifact: { uri: `s3://${bucket}/guest.js` },
      baseImageArn: `arn:aws:lambda:${REGION}:aws:microvm-image:al2023-1`,
      buildRoleArn: roleArn,
    })
  );
  const { imageArn } = await created.json();

  for (let attempt = 0; attempt < 120; attempt++) {
    const image = await getImage(imageArn);
    if (image.state === "CREATED") return imageArn;
    if (image.state !== "CREATING") throw new Error(`MicroVM image build ended in ${image.state}`);
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error("MicroVM image build did not finish");
}

/** State of a MicroVM image, or `{ state: "NOT_FOUND" }`. */
export async function getImage(imageArn) {
  const response = await microvmApi("GET", `/microvm-images/${encodeURIComponent(imageArn)}`);
  if (response.status === 404) return { state: "NOT_FOUND" };
  return (await ok("GetMicrovmImage", response)).json();
}

/** State of a MicroVM as AWS reports it, or "NOT_FOUND". */
export async function microvmState(microvmId) {
  const response = await microvmApi("GET", `/microvms/${encodeURIComponent(microvmId)}`);
  if (response.status === 404) return "NOT_FOUND";
  return (await (await ok("GetMicrovm", response)).json()).state;
}

/** A MicroVM as AWS describes it. */
export async function getMicrovm(microvmId) {
  return (await ok("GetMicrovm", await microvmApi("GET", `/microvms/${encodeURIComponent(microvmId)}`))).json();
}

/**
 * Ask AWS for a token to open a shell in a MicroVM, as the Lambda console's "Connect" does.
 * Resolves with the HTTP status and the parsed answer, since AWS refuses MicroVMs without shell access.
 */
export async function requestShellToken(microvmId, expirationInMinutes = 5) {
  const response = await microvmApi("POST", `/microvms/${encodeURIComponent(microvmId)}/shell-auth-token`, {
    expirationInMinutes,
  });
  return { status: response.status, body: await response.json().catch(() => ({})) };
}

/** Terminate a MicroVM without telling hatch, and wait until it is gone. */
export async function terminateBehindHatch(microvmId) {
  await ok("TerminateMicrovm", await microvmApi("DELETE", `/microvms/${encodeURIComponent(microvmId)}`));
  await waitForState(microvmId, ["TERMINATED", "NOT_FOUND"]);
}

/** Suspend a MicroVM the way AWS does after the idle timeout, and wait until it is suspended. */
export async function suspendBehindHatch(microvmId) {
  await ok("SuspendMicrovm", await microvmApi("POST", `/microvms/${encodeURIComponent(microvmId)}/suspend`));
  await waitForState(microvmId, ["SUSPENDED"]);
}

export async function waitForState(microvmId, states, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const state = await microvmState(microvmId);
    if (states.includes(state)) return state;
    if (Date.now() > deadline) throw new Error(`MicroVM ${microvmId} is ${state}, expected ${states.join(" / ")}`);
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}

/** The MicroVM's own endpoint, as a URL. */
export async function microvmEndpoint(microvmId) {
  const response = await ok("GetMicrovm", await microvmApi("GET", `/microvms/${encodeURIComponent(microvmId)}`));
  const { endpoint } = await response.json();
  return /^https?:\/\//.test(endpoint) ? endpoint : `https://${endpoint}`;
}

export async function issueToken(microvmId, expirationInMinutes) {
  const response = await ok(
    "CreateMicrovmAuthToken",
    await microvmApi("POST", `/microvms/${encodeURIComponent(microvmId)}/auth-token`, {
      allowedPorts: [{ port: 8080 }],
      expirationInMinutes,
    })
  );
  return (await response.json()).authToken["X-aws-proxy-auth"];
}

/**
 * Make every token issued so far stop working, as if it had expired. The emulator keeps a bounded
 * number of live tokens and drops the one closest to expiry to make room, so issuing that many
 * longer-lived tokens pushes out all 15-minute ones (including the one hatch has cached).
 */
export async function expireShortLivedTokens(microvmId, liveTokenLimit = 1000) {
  for (let issued = 0; issued < liveTokenLimit; issued += 50) {
    await Promise.all(Array.from({ length: 50 }, () => issueToken(microvmId, 60)));
  }
}

export async function listMicrovmIds() {
  const response = await ok("ListMicrovms", await microvmApi("GET", "/microvms"));
  return ((await response.json()).items ?? []).map((item) => item.microvmId);
}
