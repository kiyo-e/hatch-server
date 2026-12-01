import { randomUUID } from "node:crypto";
import type { MicroVmClient, MicroVmLifecycleState } from "./microvm.ts";
import { applyConfigPatch, type DestroyReason, type EnvMetadata, type EnvRecord, type Store } from "./store.ts";
import type { WebhookSender } from "./webhook.ts";

// Effective TTL: 8h (28,800s) MicroVM maximum lifetime minus a 15-minute safety margin.
export const MAX_VM_LIFETIME_MS = (8 * 60 - 15) * 60 * 1000;
// Refresh 15-minute JWE tokens 60 seconds before expiry.
export const TOKEN_DURATION_MINUTES = 15;
export const TOKEN_REFRESH_BUFFER_MS = 60 * 1000;
// Auto-suspend after 5 minutes of inactivity; retain suspended state up to 8 hours.
const MAX_IDLE_DURATION_SECONDS = 300;
const SUSPENDED_DURATION_SECONDS = 28800;
const MAX_VM_DURATION_SECONDS = 28800;
const MAX_BOOT_ATTEMPTS = 3;
const COLD_START_RELOAD_SECONDS = 3;
/** Retry-After for requests that failed because the store could not be read. */
const STORE_RETRY_SECONDS = 5;
// Cooldown after a RunMicrovm failure to avoid hammering AWS on repeated reloads.
export const BOOT_FAILURE_BACKOFF_MS = 30 * 1000;
// Rate-limit forced token refreshes / state checks triggered by upstream 403/404/502 responses.
export const TOKEN_FORCE_REFRESH_INTERVAL_MS = 30 * 1000;
export const VM_STATE_CHECK_INTERVAL_MS = 30 * 1000;
export const CLEANUP_RETRY_DELAY_MS = 10 * 60 * 1000;
// Wait up to 30s for TerminateMicrovm before deleting the image (AWS rejects deletion while VMs are running).
export const TERMINATION_WAIT_TIMEOUT_MS = 30 * 1000;
export const TERMINATION_POLL_INTERVAL_MS = 2 * 1000;
// RunMicrovm returns while the MicroVM is still PENDING; allow up to 75s (60s max /run hook + restore margin).
export const BOOT_WAIT_TIMEOUT_MS = 75 * 1000;
export const BOOT_POLL_INTERVAL_MS = 500;
// The /run hook answers before the app listens (it starts from a cold disk after the restore), so
// for this long after a MicroVM is started a 502 from its proxy means "still starting".
export const APP_START_GRACE_MS = 180 * 1000;
export const APP_START_POLL_INTERVAL_MS = 2 * 1000;
export const MAX_RUN_HOOK_PAYLOAD_BYTES = 4096;
export const ENV_VAR_KEY_REGEX = /^[A-Za-z_][A-Za-z0-9_]{0,255}$/;
export const MAX_CONFIG_VARS_COUNT = 50;

/** What register() accepts besides the image. */
export interface RegisterOptions {
  metadata?: EnvMetadata;
  /** Readable Config Vars. */
  configVars?: Record<string, string>;
  /** Secret Config Vars: write-only. */
  secretVars?: Record<string, string>;
}

interface StoredRegistration {
  metadata?: EnvMetadata;
  configVars?: Record<string, string>;
  secretKeys?: string[];
}

/** A change to the Config Vars: a string sets a key, null removes it. */
export interface ConfigPatch {
  vars?: Record<string, string | null>;
  secrets?: Record<string, string | null>;
}

/** The Config Vars as they may be shown: secrets appear by name only. */
export interface ConfigView {
  vars: Record<string, string>;
  secrets: string[];
}

function configView(configVars: Record<string, string> | undefined, secretKeys: readonly string[] | undefined): ConfigView {
  const secrets = new Set(secretKeys ?? []);
  const vars: Record<string, string> = {};
  for (const key of Object.keys(configVars ?? {}).sort()) {
    if (!secrets.has(key)) vars[key] = configVars![key];
  }
  return { vars, secrets: [...secrets].filter((key) => configVars !== undefined && key in configVars).sort() };
}

function assertDisjointConfigKeys(vars: Record<string, unknown> | undefined, secrets: Record<string, unknown> | undefined): void {
  const both = Object.keys(vars ?? {}).filter((key) => secrets !== undefined && key in secrets);
  if (both.length > 0) {
    throw new ConfigValidationError(`Config variable ${both[0]} is given both as a var and as a secret`);
  }
}

export function buildRunHookPayload(
  envId: string,
  configVars: Record<string, string>,
  previewBaseDomain?: string
): string {
  return JSON.stringify({
    env: {
      HATCH_ENV_ID: envId,
      ...(previewBaseDomain ? { HATCH_PREVIEW_URL: `https://${envId}.${previewBaseDomain}/` } : {}),
      ...configVars,
    },
  });
}

export class ConfigValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigValidationError";
  }
}

export class ConfigPayloadTooLargeError extends Error {
  constructor(byteLength: number) {
    super(`Runtime config payload (${byteLength} bytes) exceeds ${MAX_RUN_HOOK_PAYLOAD_BYTES}-byte limit.`);
    this.name = "ConfigPayloadTooLargeError";
  }
}

export class NotRegisteredError extends Error {
  constructor() {
    super("Preview environment is not built yet.");
    this.name = "NotRegisteredError";
  }
}

/** Thrown when the environment is re-registered or destroyed while RunMicrovm is in flight. */
export class StaleBootError extends Error {
  constructor() {
    super("Preview environment was re-registered or destroyed while the MicroVM was booting.");
    this.name = "StaleBootError";
  }
}

/** Thrown when the MicroVM runs but its app does not listen yet, and the request is not held for it. */
export class AppStartingError extends Error {
  constructor() {
    super("The app in the MicroVM is still starting.");
    this.name = "AppStartingError";
  }
}

/** Thrown when a boot is skipped due to a recent failure within BOOT_FAILURE_BACKOFF_MS. */
export class BootBackoffError extends Error {
  readonly retryAfterSeconds: number;

  constructor(retryAfterSeconds: number) {
    super("MicroVM failed to start recently; retrying later.");
    this.name = "BootBackoffError";
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

export interface PendingCleanup {
  microvmIds: string[];
  imageIdentifiers: string[];
  webhooks?: number;
}

/** Thrown when destroy leaves MicroVMs, images, or webhooks behind; the periodic sweep retries them. */
export class CleanupIncompleteError extends Error {
  readonly pending: PendingCleanup;

  constructor(pending: PendingCleanup) {
    const parts = [
      `microvms: ${pending.microvmIds.join(",") || "-"}`,
      `images: ${pending.imageIdentifiers.join(",") || "-"}`,
      ...(pending.webhooks ? [`webhooks: ${pending.webhooks}`] : []),
    ];
    super(`Cleanup incomplete (${parts.join(", ")}); it will be retried automatically.`);
    this.name = "CleanupIncompleteError";
    this.pending = pending;
  }
}

/** Thrown when an in-flight cleanup deletes the image being registered. */
export class ImageDeletedDuringCleanupError extends Error {
  constructor(imageIdentifier: string) {
    super(
      `Image ${imageIdentifier} was deleted by a pending cleanup while registering; rebuild the image and register again.`
    );
    this.name = "ImageDeletedDuringCleanupError";
  }
}

export interface EnvStatus {
  envId: string;
  registered: boolean;
  imageIdentifier?: string;
  imageVersion?: string;
  microvmId?: string;
  booting: boolean;
  metadata?: EnvMetadata;
  configKeys?: string[];
  /** First and latest registration. */
  registeredAt?: string;
  updatedAt?: string;
  /** When the current MicroVM was started and when it will be replaced. */
  createdAt?: string;
  expiresAt?: string;
  /** When the environment is destroyed automatically unless it is registered again. */
  zombieAt?: string;
  /** Resources whose deletion failed and is retried by the periodic sweep. */
  cleanupPending?: PendingCleanup;
  cleanupRetryAt?: string;
}

export type EnvState = "destroying" | "booting" | "running" | "idle";

export function envState(status: EnvStatus): EnvState {
  if (!status.registered) return "destroying";
  if (status.booting) return "booting";
  // The recorded MicroVM is kept past its lifetime until the next request replaces it.
  const expired = status.expiresAt !== undefined && Date.parse(status.expiresAt) <= Date.now();
  if (status.microvmId && !expired) return "running";
  return "idle";
}

/** Where and how to reach the MicroVM for one proxied request. */
export interface UpstreamTarget {
  endpointUrl: string;
  token: string;
  port: number;
}

/** What the lifecycle needs to know about an upstream response to decide on recovery. */
export interface UpstreamResult {
  status: number;
  /** Release the response without sending it to the client (it is being retried). */
  discard(): void;
}

export interface ServeRequest {
  /** A browser page navigation, which may be answered with the cold-start page. */
  browserNavigation: boolean;
  /** Idempotent and without a consumed body, so it can be sent to the MicroVM a second time. */
  retryable: boolean;
}

export type ServeOutcome<T> =
  | { kind: "upstream"; result: T }
  | { kind: "not-registered" }
  | { kind: "starting"; retryAfterSeconds: number }
  | { kind: "unavailable"; retryAfterSeconds: number };

export interface EnvironmentOptions {
  targetPort: number;
  coldStartLoadingPage: boolean;
  zombieTtlMs: number;
  previewBaseDomain?: string;
  executionRoleArn?: string;
  egressNetworkConnectors?: string[];
  shellIngress?: boolean;
  webhook?: WebhookSender;
  terminationWaitTimeoutMs?: number;
  terminationPollIntervalMs?: number;
  bootWaitTimeoutMs?: number;
  bootPollIntervalMs?: number;
  /** How long after a MicroVM is started a 502 from it is taken as "the app is still starting". */
  appStartGraceMs?: number;
  appStartPollIntervalMs?: number;
}

interface ActiveVm {
  microvmId: string;
  endpointUrl: string;
  createdAt: number;
}

function activeVm(env: EnvRecord): ActiveVm | null {
  if (!env.microvmId || !env.endpointUrl || !env.vmCreatedAt) return null;
  if (Date.now() - env.vmCreatedAt >= MAX_VM_LIFETIME_MS) return null;
  return { microvmId: env.microvmId, endpointUrl: env.endpointUrl, createdAt: env.vmCreatedAt };
}

const iso = (ms: number | undefined) => (ms === undefined ? undefined : new Date(ms).toISOString());

/**
 * Lifecycle of one preview environment: boots its MicroVM on demand, replaces it before the 8-hour
 * limit, issues proxy tokens, recovers from dead VMs and expired tokens, and cleans up after itself.
 *
 * Persistent state lives in the Store; this object only holds what is safe to lose on restart
 * (in-flight boots, cached tokens, rate limits).
 */
export class PreviewEnvironment {
  readonly envId: string;
  private readonly store: Store;
  private readonly aws: MicroVmClient;
  private readonly options: EnvironmentOptions;

  /** The boot in flight, and the registration (generation) it boots for. */
  private boot: { generation: string; promise: Promise<ActiveVm> } | null = null;
  /** Boots that have not finished yet, including ones a newer registration has made stale. */
  private bootsInFlight = 0;
  private lastBootFailure: { generation: string; at: number } | null = null;
  /**
   * Counts every boot started and every MicroVM recorded or forgotten by this object. A row that
   * was being read from the store across such a change may already be out of date.
   */
  private vmRevision = 0;
  /** Requests currently inside serve(). */
  private serving = 0;
  private cachedToken: { microvmId: string; token: string; expiresAt: number } | null = null;
  private tokenPromise: { microvmId: string; promise: Promise<string> } | null = null;
  private lastForcedTokenRefresh: { microvmId: string; at: number } | null = null;
  private vmStateCheck: { microvmId: string; at: number; promise: Promise<MicroVmLifecycleState> } | null = null;
  private startupStateProbe: { microvmId: string; at: number; promise: Promise<MicroVmLifecycleState> } | null = null;
  /** The MicroVMs whose app has answered a request, and so are past their startup (the latest few). */
  private readonly appAnsweredVmIds = new Set<string>();

  /** Serializes register, destroy, and cleanup retries. */
  private exclusiveChain: Promise<void> = Promise.resolve();
  private exclusivePending = 0;
  /** Images waiting to be registered, so cleanups queued ahead of them do not delete them. */
  private readonly registrationIntents = new Map<string, number>();
  private imageDeletionInFlight: { imageIdentifier: string; promise: Promise<void> } | null = null;
  private readonly background = new Set<Promise<void>>();

  constructor(envId: string, store: Store, aws: MicroVmClient, options: EnvironmentOptions) {
    this.envId = envId;
    this.store = store;
    this.aws = aws;
    this.options = options;
  }

  /**
   * Register a built MicroVM image. The previous MicroVM is terminated and the next request boots
   * the new image.
   */
  async register(
    imageIdentifier: string,
    imageVersion?: string,
    registration?: RegisterOptions
  ): Promise<void> {
    // Readable and secret Config Vars are stored as one set plus the names of the secret ones.
    // Giving either kind replaces the whole set; giving neither keeps what is stored.
    let options: StoredRegistration | undefined;
    if (registration) {
      const { metadata, configVars, secretVars } = registration;
      if (configVars === undefined && secretVars === undefined) {
        options = { metadata };
      } else {
        assertDisjointConfigKeys(configVars, secretVars);
        options = {
          metadata,
          configVars: { ...configVars, ...secretVars },
          secretKeys: Object.keys(secretVars ?? {}),
        };
      }
    }
    if (options?.configVars && Object.keys(options.configVars).length > 0) {
      this.assertValidConfigVars(options.configVars);
    }

    const deletion =
      this.imageDeletionInFlight?.imageIdentifier === imageIdentifier
        ? this.imageDeletionInFlight.promise
        : null;

    this.registrationIntents.set(imageIdentifier, (this.registrationIntents.get(imageIdentifier) ?? 0) + 1);
    try {
      return await this.exclusive(() => this.registerLocked(imageIdentifier, imageVersion, options, deletion));
    } finally {
      const count = (this.registrationIntents.get(imageIdentifier) ?? 1) - 1;
      if (count > 0) {
        this.registrationIntents.set(imageIdentifier, count);
      } else {
        this.registrationIntents.delete(imageIdentifier);
      }
    }
  }

  private assertValidConfigVars(configVars: Record<string, string>): void {
    const keys = Object.keys(configVars);
    if (keys.length > MAX_CONFIG_VARS_COUNT) {
      throw new ConfigValidationError(`At most ${MAX_CONFIG_VARS_COUNT} config variables are allowed.`);
    }
    for (const key of keys) {
      if (!ENV_VAR_KEY_REGEX.test(key)) {
        throw new ConfigValidationError(`Invalid config variable key: ${key}`);
      }
      if (configVars[key].includes("\0")) {
        throw new ConfigValidationError(`Config variable ${key} must not contain NUL bytes`);
      }
    }
    const payload = buildRunHookPayload(this.envId, configVars, this.options.previewBaseDomain);
    const byteLength = Buffer.byteLength(payload, "utf8");
    if (byteLength > MAX_RUN_HOOK_PAYLOAD_BYTES) {
      throw new ConfigPayloadTooLargeError(byteLength);
    }
  }

  private async registerLocked(
    imageIdentifier: string,
    imageVersion: string | undefined,
    options: StoredRegistration | undefined,
    deletion: Promise<void> | null
  ): Promise<void> {
    if (deletion && (await deletion.then(() => true, () => false))) {
      throw new ImageDeletedDuringCleanupError(imageIdentifier);
    }

    // Nothing in memory has to be reset here: boots and their backoff are tied to the generation
    // they were started for, and tokens to their MicroVM.
    const now = Date.now();
    const { previousMicrovmId } = await this.store.registerEnv({
      envId: this.envId,
      imageIdentifier,
      imageVersion,
      generation: randomUUID(),
      zombieAt: now + this.options.zombieTtlMs,
      now,
      cleanupRetryAt: now + CLEANUP_RETRY_DELAY_MS,
      metadata: options?.metadata,
      configVars: options?.configVars,
      secretKeys: options?.secretKeys,
    });

    if (previousMicrovmId) {
      await this.processCleanups({ microvmIds: [previousMicrovmId], imageIdentifiers: [] });
    }
  }

  /**
   * Terminate any running MicroVM and bump generation so the next request boots a fresh MicroVM.
   * Returns false when the environment is not registered.
   */
  async restart(): Promise<boolean> {
    return this.exclusive(async () => {
      const result = await this.store.resetVm(this.envId, randomUUID(), Date.now() + CLEANUP_RETRY_DELAY_MS);
      if (!result) return false;
      this.vmRevision++;
      if (result.previousMicrovmId) {
        await this.processCleanups({ microvmIds: [result.previousMicrovmId], imageIdentifiers: [] });
      }
      return true;
    });
  }

  /**
   * The Config Vars as they may be shown: readable ones with their values, secrets by name only.
   * A secret's value goes to the MicroVM and is never handed back by the API or the admin UI.
   */
  async getConfig(): Promise<ConfigView | undefined> {
    const env = await this.store.getEnv(this.envId);
    return env ? configView(env.configVars, env.secretKeys) : undefined;
  }

  /**
   * Set (string) or remove (null) Config Vars. A key set through `secrets` becomes a secret and one
   * set through `vars` becomes readable, whatever it was before; `null` removes it from either.
   */
  async patchConfig(change: ConfigPatch): Promise<ConfigView | undefined> {
    assertDisjointConfigKeys(change.vars, change.secrets);
    const patch: Record<string, string | null> = { ...change.vars, ...change.secrets };
    const patchSecretKeys = Object.entries(change.secrets ?? {})
      .filter(([, value]) => value !== null)
      .map(([key]) => key);
    for (const key of Object.keys(patch)) {
      if (!ENV_VAR_KEY_REGEX.test(key)) {
        throw new ConfigValidationError(`Invalid config variable key: ${key}`);
      }
    }

    return this.exclusive(async () => {
      const current = await this.store.getEnv(this.envId);
      if (!current) return undefined;
      const merged = applyConfigPatch(current.configVars, patch);
      if (Object.keys(merged).length > 0) {
        this.assertValidConfigVars(merged);
      }

      const now = Date.now();
      const result = await this.store.patchConfigVars(
        this.envId,
        patch,
        randomUUID(),
        now,
        now + CLEANUP_RETRY_DELAY_MS,
        patchSecretKeys
      );
      if (!result) return undefined;
      this.vmRevision++;
      if (result.previousMicrovmId) {
        await this.processCleanups({ microvmIds: [result.previousMicrovmId], imageIdentifiers: [] });
      }
      return configView(result.configVars, result.secretKeys);
    });
  }

  /**
   * Destroy the environment: terminate its MicroVM and delete its image.
   * Throws CleanupIncompleteError if an AWS deletion or webhook delivery fails (the periodic sweep retries it).
   */
  async destroy(options?: { reason?: DestroyReason; notifyWebhook?: boolean }): Promise<void> {
    return this.exclusive(() => this.destroyLocked(options));
  }

  private async destroyLocked(options?: { reason?: DestroyReason; notifyWebhook?: boolean }): Promise<void> {
    const reason: DestroyReason = options?.reason ?? "api";
    const shouldNotify = Boolean(this.options.webhook) && (options?.notifyWebhook ?? reason !== "api");
    const now = Date.now();
    await this.store.destroyEnv(
      this.envId,
      now + CLEANUP_RETRY_DELAY_MS,
      shouldNotify ? { enqueueWebhook: { reason, destroyedAt: now } } : undefined
    );

    const remaining = await this.processCleanups();
    if (remaining) {
      throw new CleanupIncompleteError(remaining);
    }
  }

  /**
   * Periodic maintenance: destroy the environment once its idle TTL has passed, otherwise retry
   * pending cleanups. Returns what is still left to clean up.
   */
  async sweep(now = Date.now()): Promise<PendingCleanup | null> {
    return this.exclusive(async () => {
      // Evaluated inside the queue so a registration queued ahead of this sweep is respected.
      const env = await this.store.getEnv(this.envId);
      if (env && env.zombieAt <= now) {
        try {
          await this.destroyLocked({ reason: "zombie" });
          return null;
        } catch (err) {
          if (err instanceof CleanupIncompleteError) return err.pending;
          throw err;
        }
      }
      return this.processCleanups();
    });
  }

  async status(): Promise<EnvStatus> {
    const [env, cleanups] = await Promise.all([this.store.getEnv(this.envId), this.store.listCleanups(this.envId)]);
    const webhookCount = cleanups.filter((c) => c.kind === "webhook").length;
    const cleanup =
      cleanups.length > 0
        ? {
            cleanupPending: {
              microvmIds: cleanups.filter((c) => c.kind === "microvm").map((c) => c.resourceId),
              imageIdentifiers: cleanups.filter((c) => c.kind === "image").map((c) => c.resourceId),
              ...(webhookCount > 0 ? { webhooks: webhookCount } : {}),
            },
            cleanupRetryAt: iso(Math.min(...cleanups.map((c) => c.retryAt))),
          }
        : {};

    if (!env) {
      return { envId: this.envId, registered: false, booting: false, ...cleanup };
    }
    const configKeys = env.configVars ? Object.keys(env.configVars).sort() : [];
    return {
      envId: this.envId,
      registered: true,
      imageIdentifier: env.imageIdentifier,
      imageVersion: env.imageVersion,
      microvmId: env.microvmId,
      booting: this.boot?.generation === env.generation,
      ...(env.metadata ? { metadata: env.metadata } : {}),
      ...(configKeys.length > 0 ? { configKeys } : {}),
      registeredAt: iso(env.registeredAt),
      updatedAt: iso(env.updatedAt),
      createdAt: iso(env.vmCreatedAt),
      expiresAt: env.vmCreatedAt ? iso(env.vmCreatedAt + MAX_VM_LIFETIME_MS) : undefined,
      zombieAt: iso(env.zombieAt),
      ...cleanup,
    };
  }

  /** True when nothing is in flight, so the in-memory object can be dropped. */
  get idle(): boolean {
    return (
      this.serving === 0 &&
      this.bootsInFlight === 0 &&
      this.tokenPromise === null &&
      this.exclusivePending === 0 &&
      this.background.size === 0
    );
  }

  /** Resolves once background work (cold-start boots, stale VM cleanup) has finished. */
  async settled(): Promise<void> {
    while (this.background.size > 0) {
      await Promise.all(this.background);
    }
  }

  /**
   * Serve one request: make sure a MicroVM is running, then call `forward` with its endpoint and a
   * valid token. Expired tokens and dead VMs are recovered from by calling `forward` again.
   */
  async serve<T extends UpstreamResult>(
    request: ServeRequest,
    forward: (target: UpstreamTarget) => Promise<T>
  ): Promise<ServeOutcome<T>> {
    this.serving++;
    try {
      return await this.serveRequest(request, forward);
    } finally {
      this.serving--;
    }
  }

  private async serveRequest<T extends UpstreamResult>(
    request: ServeRequest,
    forward: (target: UpstreamTarget) => Promise<T>
  ): Promise<ServeOutcome<T>> {
    let env: EnvRecord | undefined;
    try {
      env = await this.currentEnv();
    } catch (err) {
      return this.storeUnavailable(err);
    }
    if (!env) {
      return { kind: "not-registered" };
    }

    // From here to the boot decision nothing is awaited, so `env` is still current when it is used.
    if (!activeVm(env) && this.options.coldStartLoadingPage && request.browserNavigation) {
      const backoffSeconds = this.bootBackoffRemainingSeconds(env.generation);
      if (backoffSeconds > 0) {
        return { kind: "unavailable", retryAfterSeconds: backoffSeconds };
      }
      this.runInBackground(
        this.ensureRunningMicroVm(env).then(
          () => {},
          (err) => {
            if (err instanceof StaleBootError || err instanceof NotRegisteredError) return;
            console.error(`[env ${this.envId}] background boot failed:`, err);
          }
        )
      );
      return { kind: "starting", retryAfterSeconds: COLD_START_RELOAD_SECONDS };
    }

    try {
      return { kind: "upstream", result: await this.forwardWithRecovery(request, forward, env) };
    } catch (err) {
      if (err instanceof NotRegisteredError) {
        return { kind: "not-registered" };
      }
      // The failure that started the backoff has already been logged once.
      if (err instanceof BootBackoffError) {
        return { kind: "unavailable", retryAfterSeconds: err.retryAfterSeconds };
      }
      if (err instanceof AppStartingError) {
        return { kind: "starting", retryAfterSeconds: COLD_START_RELOAD_SECONDS };
      }
      // AWS error details stay in the log; viewers only learn that the preview is unavailable.
      console.error(`[env ${this.envId}] failed to serve request:`, err);
      return { kind: "unavailable", retryAfterSeconds: 5 };
    }
  }

  /** The store cannot be read (a database server may be down): viewers only learn that the preview is unavailable. */
  private storeUnavailable(err: unknown): { kind: "unavailable"; retryAfterSeconds: number } {
    console.error(`[env ${this.envId}] cannot read the environment from the store:`, err);
    return { kind: "unavailable", retryAfterSeconds: STORE_RETRY_SECONDS };
  }

  private async forwardWithRecovery<T extends UpstreamResult>(
    request: ServeRequest,
    forward: (target: UpstreamTarget) => Promise<T>,
    env: EnvRecord
  ): Promise<T> {
    const port = this.options.targetPort;
    const vm = await this.ensureRunningMicroVm(env);
    let token = await this.getValidToken(vm.microvmId);

    // A request that cannot be replayed gets exactly one attempt, whatever comes back.
    if (!request.retryable) {
      const once = await forward({ endpointUrl: vm.endpointUrl, token, port });
      this.noteAppAnswer(vm, once);
      return once;
    }

    // `unreachable` is set instead of `result` when the endpoint could not be connected to at all.
    let result: T | undefined;
    let unreachable: unknown;
    try {
      result = await forward({ endpointUrl: vm.endpointUrl, token, port });
    } catch (err) {
      unreachable = err;
    }

    if (result?.status === 403) {
      const refreshed = await this.refreshTokenAfter403(vm.microvmId, token);
      if (refreshed) {
        result.discard();
        token = refreshed;
        result = await forward({ endpointUrl: vm.endpointUrl, token, port });
      }
    }
    // Only now: a 403 that the proxy gave for a stale token is not an answer from the app.
    this.noteAppAnswer(vm, result);

    // A MicroVM that is gone shows up as 410 / 404 / 502 from the proxy in front of it, or as an
    // endpoint that no longer accepts connections. Either way, ask AWS before replacing it.
    if (!result || result.status === 410 || result.status === 404 || result.status === 502) {
      const vmState = await this.checkVmState(vm.microvmId);
      if (vmState === "TERMINATED" || vmState === "TERMINATING" || vmState === "NOT_FOUND") {
        result?.discard();
        if (this.appMayBeStarting(vm)) {
          throw await this.appStartFailed(vm, env);
        }
        await this.invalidateVm(vm.microvmId);
        // The replacement's app is starting too, so its first answer gets the same treatment.
        const freshVm = await this.ensureRunningMicroVm();
        const freshToken = await this.getValidToken(freshVm.microvmId);
        let fresh: T | undefined;
        let freshUnreachable: unknown;
        try {
          fresh = await forward({ endpointUrl: freshVm.endpointUrl, token: freshToken, port });
        } catch (err) {
          freshUnreachable = err;
        }
        this.noteAppAnswer(freshVm, fresh);
        return this.answerOrWaitForApp(request, freshVm, freshToken, fresh, freshUnreachable, forward, env);
      }
    }

    return this.answerOrWaitForApp(request, vm, token, result, unreachable, forward, env);
  }

  /**
   * Pass on the MicroVM's answer, unless it says that the app is not listening yet: then a browser
   * gets the cold-start page, which reloads by itself, and anything else is held until the app answers.
   */
  private async answerOrWaitForApp<T extends UpstreamResult>(
    request: ServeRequest,
    vm: ActiveVm,
    token: string,
    result: T | undefined,
    unreachable: unknown,
    forward: (target: UpstreamTarget) => Promise<T>,
    env: EnvRecord
  ): Promise<T> {
    if ((!result || result.status === 502) && this.appMayBeStarting(vm)) {
      result?.discard();
      if (request.browserNavigation && this.options.coldStartLoadingPage) {
        throw new AppStartingError();
      }
      return this.forwardOnceAppAnswers(vm, token, forward, env);
    }

    if (!result) {
      throw unreachable;
    }
    return result;
  }

  /**
   * Whether the app in this MicroVM may not be listening yet: it was started recently and has not
   * answered a request so far. (What has answered is only remembered in memory; after a restart of
   * hatch, a young MicroVM counts as starting again until its next answer.)
   */
  private appMayBeStarting(vm: ActiveVm): boolean {
    if (this.appAnsweredVmIds.has(vm.microvmId)) return false;
    return Date.now() - vm.createdAt < (this.options.appStartGraceMs ?? APP_START_GRACE_MS);
  }

  /** Remember that the app answered. 502, 404 and 410 may come from the proxy in front of it instead. */
  private noteAppAnswer(vm: ActiveVm, result: UpstreamResult | undefined): void {
    if (result && result.status !== 502 && result.status !== 404 && result.status !== 410) {
      this.appAnsweredVmIds.add(vm.microvmId);
      // A late answer from a MicroVM that was already replaced must not push out the current one.
      if (this.appAnsweredVmIds.size > 8) {
        this.appAnsweredVmIds.delete(this.appAnsweredVmIds.values().next().value!);
      }
    }
  }

  /**
   * Send the request again every few seconds until the app answers. When the grace period ends,
   * the last answer (or connection error) is passed on as it is.
   */
  private async forwardOnceAppAnswers<T extends UpstreamResult>(
    vm: ActiveVm,
    token: string,
    forward: (target: UpstreamTarget) => Promise<T>,
    env: EnvRecord
  ): Promise<T> {
    const pollIntervalMs = this.options.appStartPollIntervalMs ?? APP_START_POLL_INTERVAL_MS;
    const deadline = vm.createdAt + (this.options.appStartGraceMs ?? APP_START_GRACE_MS);
    for (;;) {
      await new Promise((resolve) => setTimeout(resolve, pollIntervalMs));

      let result: T | undefined;
      let unreachable: unknown;
      try {
        result = await forward({ endpointUrl: vm.endpointUrl, token, port: this.options.targetPort });
      } catch (err) {
        // The client went away: nobody is waiting for the answer any more.
        if (err instanceof Error && err.name === "AbortError") throw err;
        unreachable = err;
      }
      this.noteAppAnswer(vm, result);
      // 404 and 410 may be the app's own answer, or the proxy's for a MicroVM that is gone.
      const maybeGone = !result || result.status === 502 || result.status === 404 || result.status === 410;
      if (result && !maybeGone) return result;

      const state = await this.startupVmState(vm.microvmId, pollIntervalMs);
      if (state === "TERMINATED" || state === "TERMINATING" || state === "NOT_FOUND") {
        result?.discard();
        throw await this.appStartFailed(vm, env);
      }
      if (result && result.status !== 502) return result;
      if (Date.now() + pollIntervalMs > deadline) {
        if (!result) throw unreachable;
        return result;
      }
      result?.discard();
    }
  }

  /** GetMicrovm for the requests waiting on one starting MicroVM: they share one call per poll interval. */
  private startupVmState(microvmId: string, maxAgeMs: number): Promise<MicroVmLifecycleState> {
    const cached = this.startupStateProbe;
    if (cached && cached.microvmId === microvmId && Date.now() - cached.at < maxAgeMs) {
      return cached.promise;
    }
    const promise = this.aws.getMicroVmState(microvmId).catch(() => "UNKNOWN" as const);
    this.startupStateProbe = { microvmId, at: Date.now(), promise };
    return promise;
  }

  /**
   * The MicroVM stopped before its app ever answered: the app crashed while starting. Booting
   * another one right away would crash the same way, so this counts as a failed boot.
   */
  private async appStartFailed(vm: ActiveVm, env: EnvRecord): Promise<BootBackoffError> {
    // The backoff is in place before the MicroVM is forgotten, so that a request reading the
    // environment in between does not boot the next one.
    this.lastBootFailure = { generation: env.generation, at: Date.now() };
    console.error(`[env ${this.envId}] MicroVM ${vm.microvmId} stopped while its app was starting`);
    await this.invalidateVm(vm.microvmId);
    return new BootBackoffError(Math.ceil(BOOT_FAILURE_BACKOFF_MS / 1000));
  }

  /**
   * The environment's row, read again whenever this object started a boot or recorded or forgot a
   * MicroVM while the store was being read. What it resolves with is therefore current at the moment
   * the caller continues, and stays so for as long as the caller does not await anything.
   *
   * The store is asynchronous, so without this a request could act on a row from before a boot
   * finished and boot a second MicroVM, which would then replace the first one and leave it running.
   */
  private async currentEnv(): Promise<EnvRecord | undefined> {
    for (;;) {
      const revision = this.vmRevision;
      const env = await this.store.getEnv(this.envId);
      if (this.vmRevision === revision) return env;
    }
  }

  /**
   * The MicroVM to send requests to, booting one if there is none.
   * `current` is a row the caller has just received from currentEnv() without awaiting anything since.
   */
  private async ensureRunningMicroVm(current?: EnvRecord): Promise<ActiveVm> {
    for (let attempt = 1; ; attempt++) {
      const env = current ?? (await this.currentEnv());
      current = undefined;
      if (!env) {
        throw new NotRegisteredError();
      }

      const vm = activeVm(env);
      if (vm) {
        return vm;
      }

      try {
        return await this.startOrJoinBoot(env);
      } catch (err) {
        if (err instanceof StaleBootError && attempt < MAX_BOOT_ATTEMPTS) {
          continue;
        }
        throw err;
      }
    }
  }

  private startOrJoinBoot(env: EnvRecord): Promise<ActiveVm> {
    // Only a boot for this very registration is joined. One for an earlier registration is stale:
    // it discards its MicroVM when it finishes, and is simply no longer waited for.
    const { generation } = env;
    if (this.boot?.generation === generation) {
      return this.boot.promise;
    }

    const backoffSeconds = this.bootBackoffRemainingSeconds(generation);
    if (backoffSeconds > 0) {
      return Promise.reject(new BootBackoffError(backoffSeconds));
    }

    this.vmRevision++;
    this.bootsInFlight++;
    const promise: Promise<ActiveVm> = this.provisionNewMicroVm(env)
      .then(
        (vm) => {
          if (this.lastBootFailure?.generation === generation) this.lastBootFailure = null;
          return vm;
        },
        (err: unknown) => {
          if (this.boot?.promise === promise && !(err instanceof StaleBootError)) {
            this.lastBootFailure = { generation, at: Date.now() };
          }
          throw err;
        }
      )
      .finally(() => {
        this.bootsInFlight--;
        if (this.boot?.promise === promise) {
          this.boot = null;
        }
      });
    this.boot = { generation, promise };
    return promise;
  }

  /** Seconds until booting may be tried again after a failed boot of this registration. */
  private bootBackoffRemainingSeconds(generation: string): number {
    if (this.lastBootFailure?.generation !== generation) return 0;
    const remainingMs = this.lastBootFailure.at + BOOT_FAILURE_BACKOFF_MS - Date.now();
    return remainingMs > 0 ? Math.ceil(remainingMs / 1000) : 0;
  }

  private async provisionNewMicroVm(env: EnvRecord): Promise<ActiveVm> {
    if (env.microvmId) {
      // The recorded MicroVM is past its lifetime; if it cannot be terminated now, the sweep retries.
      const expired = env.microvmId;
      try {
        await this.aws.terminateMicroVm(expired);
      } catch (err) {
        console.error(`[env ${this.envId}] TerminateMicrovm(${expired}) failed:`, err);
        await this.store.enqueueCleanup(this.envId, "microvm", expired, Date.now() + CLEANUP_RETRY_DELAY_MS);
      }
    }
    this.cachedToken = null;

    const hasConfigVars = Boolean(env.configVars && Object.keys(env.configVars).length > 0);
    const runHookPayload = buildRunHookPayload(this.envId, env.configVars ?? {}, this.options.previewBaseDomain);
    const baseRunParams = {
      imageIdentifier: env.imageIdentifier,
      imageVersion: env.imageVersion,
      maxIdleDurationSeconds: MAX_IDLE_DURATION_SECONDS,
      autoResumeEnabled: true,
      suspendedDurationSeconds: SUSPENDED_DURATION_SECONDS,
      maximumDurationInSeconds: MAX_VM_DURATION_SECONDS,
      executionRoleArn: this.options.executionRoleArn,
      egressNetworkConnectors: this.options.egressNetworkConnectors,
      shellIngress: this.options.shellIngress,
    };

    let started;
    try {
      started = await this.aws.runMicroVm({
        ...baseRunParams,
        // Idempotency token prevents duplicate MicroVMs when the HTTP client retries 5xx/429.
        clientToken: randomUUID(),
        runHookPayload,
      });
    } catch (err) {
      // AWS rejects runHookPayload with HTTP 400 when the image was built without a /run hook.
      // Only fall back when no user Config Vars were configured so explicit overrides never silently drop.
      if (
        !hasConfigVars &&
        err instanceof Error &&
        /RunMicrovm failed \(400\)/i.test(err.message) &&
        /run hook/i.test(err.message)
      ) {
        started = await this.aws.runMicroVm({
          ...baseRunParams,
          clientToken: randomUUID(),
        });
      } else {
        throw err;
      }
    }

    const vm: ActiveVm = {
      microvmId: started.microvmId,
      endpointUrl: started.endpointUrl,
      createdAt: Date.now(),
    };

    if (started.state !== "RUNNING") {
      try {
        await this.waitUntilRunning(vm.microvmId);
      } catch (err) {
        // It never came up: make sure it does not keep running (and billing) unnoticed.
        await this.discardMicroVm(vm.microvmId);
        throw err;
      }
    }

    let recorded: boolean;
    try {
      recorded = await this.store.setVm(this.envId, env.generation, vm);
    } catch (err) {
      // It runs, but nothing says so: without this it would never be terminated.
      await this.discardMicroVm(vm.microvmId);
      throw err;
    }
    // The environment was re-registered or destroyed while RunMicrovm was in flight: this VM runs
    // the wrong image (or none should run at all), so get rid of it and report the boot stale.
    if (!recorded) {
      await this.discardMicroVm(vm.microvmId);
      throw new StaleBootError();
    }
    this.vmRevision++;
    return vm;
  }

  /**
   * Get rid of a MicroVM that no environment row points at: queue it for termination and process
   * the queue in the background. Never rejects.
   */
  private async discardMicroVm(microvmId: string): Promise<void> {
    try {
      await this.store.enqueueCleanup(this.envId, "microvm", microvmId, Date.now() + CLEANUP_RETRY_DELAY_MS);
    } catch (err) {
      // The store is failing, so the MicroVM cannot even be queued: terminate it right away.
      console.error(`[env ${this.envId}] could not queue MicroVM ${microvmId} for termination:`, err);
      await this.aws.terminateMicroVm(microvmId).catch((terminateErr) => {
        console.error(`[env ${this.envId}] TerminateMicrovm(${microvmId}) failed; it is still running:`, terminateErr);
      });
      return;
    }
    this.runInBackground(
      this.exclusive(() => this.processCleanups({ microvmIds: [microvmId], imageIdentifiers: [] })).then(
        () => {},
        (err) => console.error(`[env ${this.envId}] cleanup of discarded MicroVM ${microvmId} failed:`, err)
      )
    );
  }

  /** Poll GetMicrovm until a freshly started MicroVM accepts requests. */
  private async waitUntilRunning(microvmId: string): Promise<void> {
    const timeoutMs = this.options.bootWaitTimeoutMs ?? BOOT_WAIT_TIMEOUT_MS;
    const pollIntervalMs = this.options.bootPollIntervalMs ?? BOOT_POLL_INTERVAL_MS;
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const state = await this.aws.getMicroVmState(microvmId).catch(() => "UNKNOWN" as const);
      if (state === "RUNNING") return;
      if (state === "TERMINATED" || state === "TERMINATING" || state === "NOT_FOUND") {
        throw new Error(`MicroVM ${microvmId} stopped while starting (state: ${state})`);
      }
      if (Date.now() + pollIntervalMs > deadline) {
        throw new Error(`MicroVM ${microvmId} did not reach RUNNING within ${timeoutMs}ms (state: ${state})`);
      }
      await new Promise((resolve) => setTimeout(resolve, pollIntervalMs));
    }
  }

  private async invalidateVm(deadMicrovmId: string): Promise<void> {
    if (this.cachedToken?.microvmId === deadMicrovmId) this.cachedToken = null;
    if (this.tokenPromise?.microvmId === deadMicrovmId) this.tokenPromise = null;
    await this.store.clearVm(this.envId, deadMicrovmId);
    this.vmRevision++;
  }

  private checkVmState(microvmId: string): Promise<MicroVmLifecycleState> {
    const cached = this.vmStateCheck;
    if (cached && cached.microvmId === microvmId && Date.now() - cached.at < VM_STATE_CHECK_INTERVAL_MS) {
      return cached.promise;
    }
    const promise = this.aws.getMicroVmState(microvmId).catch(() => "UNKNOWN" as const);
    this.vmStateCheck = { microvmId, at: Date.now(), promise };
    return promise;
  }

  private async refreshTokenAfter403(microvmId: string, staleToken: string): Promise<string | null> {
    const cached = this.cachedToken;
    if (cached && cached.microvmId === microvmId && cached.token !== staleToken) {
      return cached.token;
    }
    if (this.tokenPromise?.microvmId === microvmId) {
      const joined = await this.tokenPromise.promise;
      return joined !== staleToken ? joined : null;
    }
    if (!this.claimForcedTokenRefresh(microvmId)) {
      return null;
    }
    this.cachedToken = null;
    return this.getValidToken(microvmId);
  }

  private claimForcedTokenRefresh(microvmId: string): boolean {
    const last = this.lastForcedTokenRefresh;
    const now = Date.now();
    if (last && last.microvmId === microvmId && now - last.at < TOKEN_FORCE_REFRESH_INTERVAL_MS) {
      return false;
    }
    this.lastForcedTokenRefresh = { microvmId, at: now };
    return true;
  }

  private getValidToken(microvmId: string): Promise<string> {
    const cached = this.cachedToken;
    if (cached && cached.microvmId === microvmId && Date.now() < cached.expiresAt - TOKEN_REFRESH_BUFFER_MS) {
      return Promise.resolve(cached.token);
    }

    if (this.tokenPromise?.microvmId === microvmId) {
      return this.tokenPromise.promise;
    }

    const promise: Promise<string> = this.issueToken(microvmId).finally(() => {
      if (this.tokenPromise?.promise === promise) {
        this.tokenPromise = null;
      }
    });
    this.tokenPromise = { microvmId, promise };
    return promise;
  }

  private async issueToken(microvmId: string): Promise<string> {
    const issuedAt = Date.now();
    const issued = await this.aws.createMicroVmAuthToken({
      microvmId,
      expirationInMinutes: TOKEN_DURATION_MINUTES,
      allowedPort: this.options.targetPort,
    });

    if (this.tokenPromise?.microvmId === microvmId) {
      this.cachedToken = {
        microvmId,
        token: issued.token,
        expiresAt: issuedAt + issued.expirationInMinutes * 60 * 1000,
      };
    }
    return issued.token;
  }

  /** Run fn after every earlier register / destroy / cleanup has finished (never call it from within fn). */
  private exclusive<T>(fn: () => Promise<T>): Promise<T> {
    this.exclusivePending++;
    const run = this.exclusiveChain.then(fn);
    this.exclusiveChain = run.then(
      () => {},
      () => {}
    );
    return run.finally(() => {
      this.exclusivePending--;
    });
  }

  private runInBackground(task: Promise<void>): void {
    this.background.add(task);
    void task.finally(() => this.background.delete(task));
  }

  /**
   * Terminate queued MicroVMs and delete queued images (must run inside exclusive).
   * Returns the targets that are still pending, or null when nothing is left.
   */
  private async processCleanups(only?: PendingCleanup): Promise<PendingCleanup | null> {
    const queued = await this.store.listCleanups(this.envId);
    const microvmIds = queued
      .filter((c) => c.kind === "microvm" && (!only || only.microvmIds.includes(c.resourceId)))
      .map((c) => c.resourceId);
    const imageIdentifiers = queued
      .filter((c) => c.kind === "image" && (!only || only.imageIdentifiers.includes(c.resourceId)))
      .map((c) => c.resourceId);

    const terminated: string[] = [];
    for (const id of microvmIds) {
      try {
        await this.aws.terminateMicroVm(id);
        await this.store.removeCleanup(this.envId, "microvm", id);
        terminated.push(id);
      } catch (err) {
        console.error(`[env ${this.envId}] TerminateMicrovm(${id}) failed:`, err);
        await this.store.setCleanupRetryAt(this.envId, "microvm", id, Date.now() + CLEANUP_RETRY_DELAY_MS);
      }
    }

    if (imageIdentifiers.length > 0) {
      await this.waitForTermination(terminated);
    }
    for (const id of imageIdentifiers) {
      if ((await this.store.getEnv(this.envId))?.imageIdentifier === id) {
        await this.store.removeCleanup(this.envId, "image", id);
        continue;
      }
      // A registration waiting in the queue will cancel this deletion when it runs. Checked in the
      // same step that starts the deletion: register() either sees the deletion or is seen here.
      if (this.registrationIntents.has(id)) continue;
      const promise = this.aws.deleteMicroVmImage(id);
      this.imageDeletionInFlight = { imageIdentifier: id, promise };
      try {
        await promise;
        await this.store.removeCleanup(this.envId, "image", id);
      } catch (err) {
        console.error(`[env ${this.envId}] DeleteMicrovmImage(${id}) failed:`, err);
        await this.store.setCleanupRetryAt(this.envId, "image", id, Date.now() + CLEANUP_RETRY_DELAY_MS);
      } finally {
        if (this.imageDeletionInFlight?.promise === promise) this.imageDeletionInFlight = null;
      }
    }

    const webhookPayloads = only ? [] : queued.filter((c) => c.kind === "webhook").map((c) => c.resourceId);
    for (const payloadJson of webhookPayloads) {
      if (!this.options.webhook) {
        await this.store.removeCleanup(this.envId, "webhook", payloadJson);
        continue;
      }
      try {
        await this.options.webhook.sendDestroyWebhook(payloadJson);
        await this.store.removeCleanup(this.envId, "webhook", payloadJson);
      } catch (err) {
        console.error(`[env ${this.envId}] destroy webhook failed:`, err);
        await this.store.setCleanupRetryAt(this.envId, "webhook", payloadJson, Date.now() + CLEANUP_RETRY_DELAY_MS);
      }
    }

    const remaining = await this.store.listCleanups(this.envId);
    const webhookCount = remaining.filter((c) => c.kind === "webhook").length;
    const pending: PendingCleanup = {
      microvmIds: remaining.filter((c) => c.kind === "microvm").map((c) => c.resourceId),
      imageIdentifiers: remaining
        .filter((c) => c.kind === "image" && !this.registrationIntents.has(c.resourceId))
        .map((c) => c.resourceId),
      ...(webhookCount > 0 ? { webhooks: webhookCount } : {}),
    };
    return pending.microvmIds.length > 0 || pending.imageIdentifiers.length > 0 || webhookCount > 0 ? pending : null;
  }

  private async waitForTermination(microvmIds: string[]): Promise<void> {
    const timeoutMs = this.options.terminationWaitTimeoutMs ?? TERMINATION_WAIT_TIMEOUT_MS;
    const pollIntervalMs = this.options.terminationPollIntervalMs ?? TERMINATION_POLL_INTERVAL_MS;
    let waiting = [...microvmIds];
    const deadline = Date.now() + timeoutMs;
    while (waiting.length > 0) {
      const states = await Promise.all(
        waiting.map((id) => this.aws.getMicroVmState(id).catch(() => "UNKNOWN" as const))
      );
      waiting = waiting.filter((_, i) => states[i] !== "TERMINATED" && states[i] !== "NOT_FOUND");
      if (waiting.length === 0) return;
      if (Date.now() + pollIntervalMs > deadline) {
        console.error(`[env ${this.envId}] MicroVMs still terminating after ${timeoutMs}ms:`, waiting);
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, pollIntervalMs));
    }
  }
}

/**
 * All preview environments of this server.
 */
export class Environments {
  private readonly store: Store;
  private readonly aws: MicroVmClient;
  private readonly options: EnvironmentOptions;
  private readonly active = new Map<string, PreviewEnvironment>();

  constructor(store: Store, aws: MicroVmClient, options: EnvironmentOptions) {
    this.store = store;
    this.aws = aws;
    this.options = options;
  }

  private env(envId: string): PreviewEnvironment {
    let env = this.active.get(envId);
    if (!env) {
      env = new PreviewEnvironment(envId, this.store, this.aws, this.options);
      this.active.set(envId, env);
    }
    return env;
  }

  /** True when the environment is registered or still has resources to clean up. */
  private async known(envId: string): Promise<boolean> {
    const [env, cleanups] = await Promise.all([this.store.getEnv(envId), this.store.listCleanups(envId)]);
    return env !== undefined || cleanups.length > 0;
  }

  register(
    envId: string,
    imageIdentifier: string,
    imageVersion?: string,
    options?: RegisterOptions
  ): Promise<void> {
    return this.env(envId).register(imageIdentifier, imageVersion, options);
  }

  restart(envId: string): Promise<boolean> {
    return this.env(envId).restart();
  }

  getConfig(envId: string): Promise<ConfigView | undefined> {
    return this.env(envId).getConfig();
  }

  patchConfig(envId: string, change: ConfigPatch): Promise<ConfigView | undefined> {
    return this.env(envId).patchConfig(change);
  }

  destroy(envId: string, options?: { reason?: DestroyReason; notifyWebhook?: boolean }): Promise<void> {
    return this.env(envId).destroy(options);
  }

  status(envId: string): Promise<EnvStatus> {
    // Unknown ids are answered without keeping an object around for them.
    const env =
      this.active.get(envId) ?? new PreviewEnvironment(envId, this.store, this.aws, this.options);
    return env.status();
  }

  /** Registered environments (most recently registered first), then those still being destroyed. */
  async list(): Promise<EnvStatus[]> {
    const [envs, destroying] = await Promise.all([this.store.listEnvs(), this.store.destroyingEnvIds()]);
    // The two lists are read separately, so an environment destroyed in between is in both.
    const envIds = [...new Set([...envs.map((env) => env.envId), ...destroying])];
    return Promise.all(envIds.map((envId) => this.status(envId)));
  }

  async serve<T extends UpstreamResult>(
    envId: string,
    request: ServeRequest,
    forward: (target: UpstreamTarget) => Promise<T>
  ): Promise<ServeOutcome<T>> {
    // Unknown ids are answered without keeping an object around for them.
    if (!this.active.has(envId)) {
      let registered: boolean;
      try {
        registered = (await this.store.getEnv(envId)) !== undefined;
      } catch (err) {
        console.error(`[env ${envId}] cannot read the environment from the store:`, err);
        return { kind: "unavailable", retryAfterSeconds: STORE_RETRY_SECONDS };
      }
      if (!registered) {
        return { kind: "not-registered" };
      }
    }
    return this.env(envId).serve(request, forward);
  }

  /**
   * Destroy environments whose idle TTL has passed and retry cleanups that are due.
   * One failing environment never stops the others.
   */
  async sweep(now = Date.now()): Promise<void> {
    await Promise.all(
      (await this.store.dueEnvIds(now)).map(async (envId) => {
        try {
          const remaining = await this.env(envId).sweep(now);
          if (remaining) {
            console.error(`[env ${envId}] cleanup incomplete; will retry:`, remaining);
          }
        } catch (err) {
          console.error(`[env ${envId}] sweep failed:`, err);
        }
      })
    );

    for (const [envId, env] of [...this.active]) {
      if (!env.idle || (await this.known(envId))) continue;
      // Checked again: a request or a registration may have arrived while the store was being read.
      if (env.idle && this.active.get(envId) === env) {
        this.active.delete(envId);
      }
    }
  }

  /** Resolves once background work of every environment has finished. */
  async settled(): Promise<void> {
    await Promise.all([...this.active.values()].map((env) => env.settled()));
  }
}
