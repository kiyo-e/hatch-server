import { AccessVerifier } from "./access.ts";
import { loadConfig } from "./config.ts";
import { Environments } from "./environments.ts";
import { CloudWatchLogsClient } from "./logs.ts";
import { AwsMicroVmClient } from "./microvm.ts";
import { createServer, shutdownServer } from "./server.ts";
import { describeStore, openStore } from "./store.ts";
import { HttpWebhookSender } from "./webhook.ts";

const SHUTDOWN_GRACE_MS = 10_000;

const config = loadConfig();
const store = await openStore(config);
const environments = new Environments(store, new AwsMicroVmClient(config.aws), {
  targetPort: config.aws.targetPort,
  coldStartLoadingPage: config.coldStartLoadingPage,
  zombieTtlMs: config.zombieTtlMs,
  previewBaseDomain: config.previewBaseDomain,
  executionRoleArn: config.aws.executionRoleArn,
  egressNetworkConnectors: config.aws.egressNetworkConnectors,
  shellIngress: config.aws.shellIngress,
  webhook: config.destroyWebhook ? new HttpWebhookSender(config.destroyWebhook) : undefined,
});
const logs = new CloudWatchLogsClient({ region: config.aws.region, endpointUrl: config.aws.logsEndpointUrl });
const server = createServer({ config, environments, access: new AccessVerifier(config.access), logs });

// Expired environments and failed cleanups are picked up from the database, so nothing is lost
// across restarts: the first sweep after startup handles whatever became due while the server was down.
let sweeping = false;
async function sweep(): Promise<void> {
  if (sweeping) return;
  sweeping = true;
  try {
    await environments.sweep();
  } catch (err) {
    console.error("[sweep] failed:", err);
  } finally {
    sweeping = false;
  }
}
const sweepTimer = setInterval(() => void sweep(), config.sweepIntervalMs);
void sweep();

server.listen(config.port, config.host, () => {
  console.log(
    `[hatch] listening on http://${config.host}:${config.port} ` +
      `(api: ${config.apiHostname}, previews: *.${config.previewBaseDomain}, db: ${describeStore(config)})`
  );
  if (config.aws.endpointUrl) {
    console.warn(`[hatch] AWS API calls go to ${config.aws.endpointUrl}, not to AWS`);
  }
  if (config.aws.shellIngress) {
    console.warn("[hatch] AWS_SHELL_INGRESS is on: MicroVMs started from now on accept shell connections");
  }
  if (!config.access.previewAud) {
    console.warn("[hatch] CF_ACCESS_AUD is not set: preview environments are not protected by Cloudflare Access");
  }
});

let shuttingDown = false;
async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[hatch] ${signal} received, shutting down`);
  clearInterval(sweepTimer);

  await shutdownServer(server, SHUTDOWN_GRACE_MS);
  await environments.settled();
  await store.close();
  process.exit(0);
}
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));
