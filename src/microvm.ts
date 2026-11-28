import { fromNodeProviderChain } from "@aws-sdk/credential-providers";
import { AwsClient } from "aws4fetch";

const API_VERSION = "2025-09-09";

export type MicroVmLifecycleState =
  | "PENDING"
  | "RUNNING"
  | "SUSPENDING"
  | "SUSPENDED"
  | "TERMINATING"
  | "TERMINATED"
  | "NOT_FOUND"
  | "UNKNOWN";

export interface RunMicroVmParams {
  imageIdentifier: string;
  imageVersion?: string;
  maxIdleDurationSeconds: number;
  autoResumeEnabled: boolean;
  suspendedDurationSeconds: number;
  maximumDurationInSeconds?: number;
  executionRoleArn?: string;
  egressNetworkConnectors?: string[];
  /** Also accept interactive shell connections, next to the HTTP endpoint. Fixed for the MicroVM's lifetime. */
  shellIngress?: boolean;
  clientToken?: string;
  runHookPayload?: string;
}

export interface RunMicroVmResult {
  microvmId: string;
  endpointUrl: string;
  state: MicroVmLifecycleState;
}

export interface CreateAuthTokenParams {
  microvmId: string;
  expirationInMinutes: number;
  allowedPort: number;
}

export interface CreateAuthTokenResult {
  token: string;
  expirationInMinutes: number;
}

/** The compute backend. Everything hatch needs from a MicroVM provider goes through this interface. */
export interface MicroVmClient {
  runMicroVm(params: RunMicroVmParams): Promise<RunMicroVmResult>;
  createMicroVmAuthToken(params: CreateAuthTokenParams): Promise<CreateAuthTokenResult>;
  getMicroVmState(microvmId: string): Promise<MicroVmLifecycleState>;
  terminateMicroVm(microvmId: string): Promise<void>;
  deleteMicroVmImage(imageIdentifier: string): Promise<void>;
}

export interface AwsCredentials {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
}

export type AwsCredentialProvider = () => Promise<AwsCredentials>;

/** ARN of a network connector that AWS itself provides in every Region (HTTP_INGRESS, SHELL_INGRESS, ...). */
export function managedNetworkConnectorArn(region: string, name: string): string {
  return `arn:aws:lambda:${region}:aws:network-connector:aws-network-connector:${name}`;
}

/**
 * Normalize RunMicrovm `endpoint` to a URL (AWS docs describe an HTTPS URL, while examples show bare hostnames).
 */
export function normalizeEndpointUrl(endpoint: string): string {
  const trimmed = endpoint.trim();
  return /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
}

/**
 * SigV4 client for the AWS Lambda MicroVMs API (/2025-09-09/).
 *
 * Credentials come from the standard AWS provider chain (instance or task role, environment
 * variables, shared config, ...) and are re-resolved on every call so rotated role credentials are
 * picked up; the provider caches them until they are close to expiry.
 */
export class AwsMicroVmClient implements MicroVmClient {
  private readonly region: string;
  private readonly baseUrl: string;
  private readonly credentials: AwsCredentialProvider;
  private signer: { accessKeyId: string; sessionToken?: string; client: AwsClient } | null = null;

  constructor(options: { region: string; endpointUrl?: string; credentials?: AwsCredentialProvider }) {
    this.region = options.region;
    this.baseUrl = options.endpointUrl ?? `https://lambda.${options.region}.amazonaws.com`;
    this.credentials = options.credentials ?? fromNodeProviderChain();
  }

  private async signedFetch(path: string, init: RequestInit): Promise<Response> {
    const credentials = await this.credentials();
    if (
      !this.signer ||
      this.signer.accessKeyId !== credentials.accessKeyId ||
      this.signer.sessionToken !== credentials.sessionToken
    ) {
      this.signer = {
        accessKeyId: credentials.accessKeyId,
        sessionToken: credentials.sessionToken,
        client: new AwsClient({
          accessKeyId: credentials.accessKeyId,
          secretAccessKey: credentials.secretAccessKey,
          sessionToken: credentials.sessionToken || undefined,
          region: this.region,
          service: "lambda",
        }),
      };
    }
    return this.signer.client.fetch(`${this.baseUrl}/${API_VERSION}${path}`, init);
  }

  /**
   * POST /2025-09-09/microvms (RunMicrovm)
   */
  async runMicroVm(params: RunMicroVmParams): Promise<RunMicroVmResult> {
    const body: Record<string, unknown> = {
      imageIdentifier: params.imageIdentifier,
      idlePolicy: {
        maxIdleDurationSeconds: params.maxIdleDurationSeconds,
        autoResumeEnabled: params.autoResumeEnabled,
        suspendedDurationSeconds: params.suspendedDurationSeconds,
      },
      maximumDurationInSeconds: params.maximumDurationInSeconds ?? 28800,
    };

    if (params.imageVersion) {
      body.imageVersion = params.imageVersion;
    }
    if (params.executionRoleArn) {
      body.executionRoleArn = params.executionRoleArn;
    }
    if (params.egressNetworkConnectors && params.egressNetworkConnectors.length > 0) {
      body.egressNetworkConnectors = params.egressNetworkConnectors;
    }
    if (params.shellIngress) {
      // Naming any ingress connector replaces the default (HTTP_INGRESS alone), so both are listed.
      body.ingressNetworkConnectors = [
        managedNetworkConnectorArn(this.region, "HTTP_INGRESS"),
        managedNetworkConnectorArn(this.region, "SHELL_INGRESS"),
      ];
    }
    if (params.clientToken) {
      body.clientToken = params.clientToken;
    }
    if (params.runHookPayload !== undefined) {
      body.runHookPayload = params.runHookPayload;
    }

    const res = await this.signedFetch("/microvms", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });

    if (!res.ok) {
      throw new Error(`RunMicrovm failed (${res.status}): ${await res.text()}`);
    }

    const data = (await res.json()) as {
      microvmId?: string;
      endpoint?: string;
      state: MicroVmLifecycleState;
    };

    if (!data.microvmId || !data.endpoint) {
      throw new Error("RunMicrovm returned incomplete response (missing microvmId or endpoint)");
    }

    return {
      microvmId: data.microvmId,
      endpointUrl: normalizeEndpointUrl(data.endpoint),
      state: data.state,
    };
  }

  /**
   * POST /2025-09-09/microvms/{microvmIdentifier}/auth-token (CreateMicrovmAuthToken)
   */
  async createMicroVmAuthToken(params: CreateAuthTokenParams): Promise<CreateAuthTokenResult> {
    const expirationInMinutes = Math.min(60, Math.max(1, Math.floor(params.expirationInMinutes)));

    const res = await this.signedFetch(`/microvms/${encodeURIComponent(params.microvmId)}/auth-token`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        allowedPorts: [{ port: params.allowedPort }],
        expirationInMinutes,
      }),
    });

    if (!res.ok) {
      throw new Error(`CreateMicrovmAuthToken failed (${res.status}): ${await res.text()}`);
    }

    const data = (await res.json()) as { authToken?: Record<string, string> };
    const token = data.authToken?.["X-aws-proxy-auth"] ?? data.authToken?.["x-aws-proxy-auth"];

    if (!token) {
      throw new Error("CreateMicrovmAuthToken response missing X-aws-proxy-auth token");
    }

    return { token, expirationInMinutes };
  }

  /**
   * GET /2025-09-09/microvms/{microvmIdentifier} (GetMicrovm)
   */
  async getMicroVmState(microvmId: string): Promise<MicroVmLifecycleState> {
    const res = await this.signedFetch(`/microvms/${encodeURIComponent(microvmId)}`, { method: "GET" });

    if (res.status === 404) return "NOT_FOUND";
    if (!res.ok) return "UNKNOWN";

    const data = (await res.json()) as { state?: MicroVmLifecycleState };
    return data.state ?? "UNKNOWN";
  }

  /**
   * DELETE /2025-09-09/microvms/{microvmIdentifier} (TerminateMicrovm)
   */
  async terminateMicroVm(microvmId: string): Promise<void> {
    const res = await this.signedFetch(`/microvms/${encodeURIComponent(microvmId)}`, { method: "DELETE" });
    if (!res.ok && res.status !== 404) {
      throw new Error(`TerminateMicrovm failed (${res.status}): ${await res.text()}`);
    }
  }

  /**
   * DELETE /2025-09-09/microvm-images/{imageIdentifier} (DeleteMicrovmImage)
   */
  async deleteMicroVmImage(imageIdentifier: string): Promise<void> {
    const res = await this.signedFetch(`/microvm-images/${encodeURIComponent(imageIdentifier)}`, {
      method: "DELETE",
    });
    if (!res.ok && res.status !== 404) {
      throw new Error(`DeleteMicrovmImage failed (${res.status}): ${await res.text()}`);
    }
  }
}
