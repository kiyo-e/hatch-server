import { fromNodeProviderChain } from "@aws-sdk/credential-providers";
import { AwsClient } from "aws4fetch";
import type { AwsCredentialProvider } from "./microvm.ts";

export interface LogEvent {
  timestamp: number;
  message: string;
  logStreamName?: string;
}

/** Look back 14 days by default (`FilterLogEvents` requires `startTime >= 2024-01-01` when `startFromHead` is `false`). */
export const RECENT_LOGS_WINDOW_MS = 14 * 24 * 60 * 60 * 1000;

export interface LogsClient {
  fetchRecentLogs(params: { logGroup: string; microvmId?: string; limit?: number; startTime?: number }): Promise<LogEvent[]>;
}

/** Extract the image name from a MicroVM image ARN or bare identifier. */
export function imageNameFromIdentifier(imageIdentifier: string): string {
  const idx = imageIdentifier.lastIndexOf(":");
  return idx === -1 ? imageIdentifier : imageIdentifier.slice(idx + 1);
}

/** CloudWatch log group name for a MicroVM image. */
export function logGroupForImage(imageIdentifier: string, prefix = "/aws/lambda-microvms"): string {
  const cleanPrefix = prefix.replace(/\/+$/, "");
  return `${cleanPrefix}/${imageNameFromIdentifier(imageIdentifier)}`;
}

/** Encode a string for CloudWatch Logs V2 console hash routes (`%` becomes `$`). */
function encodeConsoleSegment(value: string): string {
  return encodeURIComponent(value).replaceAll("%", "$");
}

/**
 * Build a direct AWS CloudWatch Logs V2 console URL for the given region and log group,
 * optionally filtered by a MicroVM log stream prefix.
 */
export function cloudWatchConsoleUrl(region: string, logGroup: string, microvmId?: string): string {
  const encodedGroup = encodeConsoleSegment(encodeURIComponent(logGroup));
  const base = `https://${region}.console.aws.amazon.com/cloudwatch/home?region=${encodeURIComponent(
    region
  )}#logsV2:log-groups/log-group/${encodedGroup}`;
  if (!microvmId) return base;
  const streamFilter = encodeConsoleSegment(`?logStreamNameFilter=${microvmId}`);
  return `${base}${streamFilter}`;
}

/**
 * SigV4 client for CloudWatch Logs (`FilterLogEvents`).
 */
export class CloudWatchLogsClient implements LogsClient {
  private readonly region: string;
  private readonly endpointUrl: string;
  private readonly credentials: AwsCredentialProvider;
  private signer: { accessKeyId: string; sessionToken?: string; client: AwsClient } | null = null;

  constructor(options: { region: string; endpointUrl?: string; credentials?: AwsCredentialProvider }) {
    this.region = options.region;
    this.endpointUrl = (options.endpointUrl ?? `https://logs.${this.region}.amazonaws.com`).replace(/\/+$/, "");
    this.credentials = options.credentials ?? fromNodeProviderChain();
  }

  private async signedFetch(init: RequestInit): Promise<Response> {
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
          service: "logs",
        }),
      };
    }
    return this.signer.client.fetch(`${this.endpointUrl}/`, init);
  }

  async fetchRecentLogs(params: {
    logGroup: string;
    microvmId?: string;
    limit?: number;
    startTime?: number;
  }): Promise<LogEvent[]> {
    const limit = Math.min(500, Math.max(1, Math.floor(params.limit ?? 200)));
    const startTime = params.startTime ?? Date.now() - RECENT_LOGS_WINDOW_MS;
    const body: Record<string, unknown> = {
      logGroupName: params.logGroup,
      interleaved: true,
      startFromHead: false,
      startTime,
      limit,
    };
    if (params.microvmId) {
      body.logStreamNamePrefix = params.microvmId;
    }

    const res = await this.signedFetch({
      method: "POST",
      headers: {
        "Content-Type": "application/x-amz-json-1.1",
        "X-Amz-Target": "Logs_20140328.FilterLogEvents",
      },
      body: JSON.stringify(body),
    });

    if (!res.ok) {
      const text = await res.text();
      if (res.status === 400 && text.includes("ResourceNotFoundException")) {
        return [];
      }
      throw new Error(`FilterLogEvents failed (${res.status}): ${text}`);
    }

    const data = (await res.json()) as {
      events?: Array<{ timestamp?: number; message?: string; logStreamName?: string }>;
    };
    // startFromHead: false returns newest events first; reverse so logs read top-to-bottom chronologically.
    return (data.events ?? [])
      .filter((event): event is { timestamp: number; message: string; logStreamName?: string } => {
        return typeof event.timestamp === "number" && typeof event.message === "string";
      })
      .map((event) => ({
        timestamp: event.timestamp,
        message: event.message,
        ...(event.logStreamName !== undefined ? { logStreamName: event.logStreamName } : {}),
      }))
      .reverse();
  }
}
