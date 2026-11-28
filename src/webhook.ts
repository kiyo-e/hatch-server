import { createHmac } from "node:crypto";

export interface WebhookSender {
  sendDestroyWebhook(payloadJson: string): Promise<void>;
}

/** Compute an HMAC-SHA256 signature over `${timestampSeconds}.${payloadJson}` in `sha256=<hex>` format. */
export function signWebhookPayload(payloadJson: string, secret: string, timestampSeconds: number): string {
  const hex = createHmac("sha256", secret).update(`${timestampSeconds}.${payloadJson}`).digest("hex");
  return `sha256=${hex}`;
}

/**
 * Delivers teardown notifications over HTTPS/HTTP with an HMAC-SHA256 signature.
 */
export class HttpWebhookSender implements WebhookSender {
  private readonly url: string;
  private readonly secret: string;
  private readonly timeoutMs: number;

  constructor(options: { url: string; secret: string; timeoutMs?: number }) {
    this.url = options.url;
    this.secret = options.secret;
    this.timeoutMs = options.timeoutMs ?? 10_000;
  }

  async sendDestroyWebhook(payloadJson: string): Promise<void> {
    const timestampSeconds = Math.floor(Date.now() / 1000);
    const res = await fetch(this.url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Hatch-Event": "env.destroyed",
        "X-Hatch-Timestamp": String(timestampSeconds),
        "X-Hatch-Signature-256": signWebhookPayload(payloadJson, this.secret, timestampSeconds),
      },
      body: payloadJson,
      signal: AbortSignal.timeout(this.timeoutMs),
    });

    if (!res.ok) {
      const body = await res.text().catch(() => "");
      throw new Error(`Destroy webhook failed (${res.status})${body ? `: ${body}` : ""}`);
    }
    await res.body?.cancel().catch(() => {});
  }
}
