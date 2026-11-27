import { randomUUID } from "node:crypto";
import type { MicroVmClient, MicroVmLifecycleState } from "./microvm.ts";
import type { EnvRecord, Store } from "./store.ts";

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
// Cooldown after a RunMicrovm failure to avoid hammering AWS on repeated reloads.
export const BOOT_FAILURE_BACKOFF_MS = 30 * 1000;
// Rate-limit forced token refreshes / state checks triggered by upstream 403/404/502 responses.
export const TOKEN_FORCE_REFRESH_INTERVAL_MS = 30 * 1000;
export const VM_STATE_CHECK_INTERVAL_MS = 30 * 1000;
export const CLEANUP_RETRY_DELAY_MS = 10 * 60 * 1000;
// Wait up to 30s for TerminateMicrovm before deleting the image (AWS rejects deletion while VMs are running).
export const TERMINATION_WAIT_TIMEOUT_MS = 30 * 1000;
export const TERMINATION_POLL_INTERVAL_MS = 2 * 1000;
// RunMicrovm returns while the MicroVM is still PENDING; its endpoint only answers once it is RUNNING.
export const BOOT_WAIT_TIMEOUT_MS = 60 * 1000;
export const BOOT_POLL_INTERVAL_MS = 500;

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
}

/** Thrown when destroy leaves MicroVMs or images behind; the periodic sweep retries them. */
export class CleanupIncompleteError extends Error {
  readonly pending: PendingCleanup;

  constructor(pending: PendingCleanup) {
    super(
      `Cleanup incomplete (microvms: ${pending.microvmIds.join(",") || "-"}, images: ${
        pending.imageIdentifiers.join(",") || "-"
      }); it will be retried automatically.`
    );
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
  executionRoleArn?: string;
  egressNetworkConnectors?: string[];
  shellIngress?: boolean;
  terminationWaitTimeoutMs?: number;
  terminationPollIntervalMs?: number;
  bootWaitTimeoutMs?: number;
  bootPollIntervalMs?: number;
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

  private bootPromise: Promise<ActiveVm> | null = null;
  private lastBootFailureAt: number | null = null;
  private cachedToken: { microvmId: string; token: string; expiresAt: number } | null = null;
  private tokenPromise: { microvmId: string; promise: Promise<string> } | null = null;
  private lastForcedTokenRefresh: { microvmId: string; at: number } | null = null;
  private vmStateCheck: { microvmId: string; at: number; promise: Promise<MicroVmLifecycleState> } | null = null;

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
  async register(imageIdentifier: string, imageVersion?: string): Promise<void> {
    const deletion =
      this.imageDeletionInFlight?.imageIdentifier === imageIdentifier
        ? this.imageDeletionInFlight.promise
        : null;

    this.registrationIntents.set(imageIdentifier, (this.registrationIntents.get(imageIdentifier) ?? 0) + 1);
    try {
      return await this.exclusive(() => this.registerLocked(imageIdentifier, imageVersion, deletion));
    } finally {
      const count = (this.registrationIntents.get(imageIdentifier) ?? 1) - 1;
      if (count > 0) {
        this.registrationIntents.set(imageIdentifier, count);
      } else {
        this.registrationIntents.delete(imageIdentifier);
      }
    }
  }

  private async registerLocked(
    imageIdentifier: string,
    imageVersion: string | undefined,
    deletion: Promise<void> | null
  ): Promise<void> {
    if (deletion && (await deletion.then(() => true, () => false))) {
      throw new ImageDeletedDuringCleanupError(imageIdentifier);
    }

    const now = Date.now();
    const { previousMicrovmId } = this.store.registerEnv({
      envId: this.envId,
      imageIdentifier,
      imageVersion,
      generation: randomUUID(),
      zombieAt: now + this.options.zombieTtlMs,
      now,
      cleanupRetryAt: now + CLEANUP_RETRY_DELAY_MS,
    });
    this.resetRuntimeState();

    if (previousMicrovmId) {
      await this.processCleanups({ microvmIds: [previousMicrovmId], imageIdentifiers: [] });
    }
  }

  /**
   * Destroy the environment: terminate its MicroVM and delete its image.
   * Throws CleanupIncompleteError if an AWS deletion fails (the periodic sweep retries it).
   */
  async destroy(): Promise<void> {
    return this.exclusive(() => this.destroyLocked());
  }

  private async destroyLocked(): Promise<void> {
    this.store.destroyEnv(this.envId, Date.now() + CLEANUP_RETRY_DELAY_MS);
    this.resetRuntimeState();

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
      const env = this.store.getEnv(this.envId);
      if (env && env.zombieAt <= now) {
        try {
          await this.destroyLocked();
          return null;
        } catch (err) {
          if (err instanceof CleanupIncompleteError) return err.pending;
          throw err;
        }
      }
      return this.processCleanups();
    });
  }

  status(): EnvStatus {
    const env = this.store.getEnv(this.envId);
    const cleanups = this.store.listCleanups(this.envId);
    const cleanup =
      cleanups.length > 0
        ? {
            cleanupPending: {
              microvmIds: cleanups.filter((c) => c.kind === "microvm").map((c) => c.resourceId),
              imageIdentifiers: cleanups.filter((c) => c.kind === "image").map((c) => c.resourceId),
            },
            cleanupRetryAt: iso(Math.min(...cleanups.map((c) => c.retryAt))),
          }
        : {};

    if (!env) {
      return { envId: this.envId, registered: false, booting: false, ...cleanup };
    }
    return {
      envId: this.envId,
      registered: true,
      imageIdentifier: env.imageIdentifier,
      imageVersion: env.imageVersion,
      microvmId: env.microvmId,
      booting: this.bootPromise !== null,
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
      this.bootPromise === null &&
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
    const env = this.store.getEnv(this.envId);
    if (!env) {
      return { kind: "not-registered" };
    }

    if (!activeVm(env) && this.options.coldStartLoadingPage && request.browserNavigation) {
      const backoffSeconds = this.bootBackoffRemainingSeconds();
      if (backoffSeconds > 0) {
        return { kind: "unavailable", retryAfterSeconds: backoffSeconds };
      }
      this.runInBackground(
        this.ensureRunningMicroVm().then(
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
      return { kind: "upstream", result: await this.forwardWithRecovery(request, forward) };
    } catch (err) {
      if (err instanceof NotRegisteredError) {
        return { kind: "not-registered" };
      }
      // The failure that started the backoff has already been logged once.
      if (err instanceof BootBackoffError) {
        return { kind: "unavailable", retryAfterSeconds: err.retryAfterSeconds };
      }
      // AWS error details stay in the log; viewers only learn that the preview is unavailable.
      console.error(`[env ${this.envId}] failed to serve request:`, err);
      return { kind: "unavailable", retryAfterSeconds: 5 };
    }
  }

  private async forwardWithRecovery<T extends UpstreamResult>(
    request: ServeRequest,
    forward: (target: UpstreamTarget) => Promise<T>
  ): Promise<T> {
    const port = this.options.targetPort;
    const vm = await this.ensureRunningMicroVm();
    let token = await this.getValidToken(vm.microvmId);

    // A request that cannot be replayed gets exactly one attempt, whatever comes back.
    if (!request.retryable) {
      return forward({ endpointUrl: vm.endpointUrl, token, port });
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

    // A MicroVM that is gone shows up as 410 / 404 / 502 from the proxy in front of it, or as an
    // endpoint that no longer accepts connections. Either way, ask AWS before replacing it.
    if (!result || result.status === 410 || result.status === 404 || result.status === 502) {
      const vmState = await this.checkVmState(vm.microvmId);
      if (vmState === "TERMINATED" || vmState === "TERMINATING" || vmState === "NOT_FOUND") {
        result?.discard();
        this.invalidateVm(vm.microvmId);
        const freshVm = await this.ensureRunningMicroVm();
        const freshToken = await this.getValidToken(freshVm.microvmId);
        return forward({ endpointUrl: freshVm.endpointUrl, token: freshToken, port });
      }
    }

    if (!result) {
      throw unreachable;
    }
    return result;
  }

  private async ensureRunningMicroVm(): Promise<ActiveVm> {
    for (let attempt = 1; ; attempt++) {
      const env = this.store.getEnv(this.envId);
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
    if (!this.bootPromise) {
      const backoffSeconds = this.bootBackoffRemainingSeconds();
      if (backoffSeconds > 0) {
        return Promise.reject(new BootBackoffError(backoffSeconds));
      }

      const boot: Promise<ActiveVm> = this.provisionNewMicroVm(env)
        .then(
          (vm) => {
            if (this.bootPromise === boot) this.lastBootFailureAt = null;
            return vm;
          },
          (err: unknown) => {
            if (this.bootPromise === boot && !(err instanceof StaleBootError)) {
              this.lastBootFailureAt = Date.now();
            }
            throw err;
          }
        )
        .finally(() => {
          if (this.bootPromise === boot) {
            this.bootPromise = null;
          }
        });
      this.bootPromise = boot;
    }
    return this.bootPromise;
  }

  private bootBackoffRemainingSeconds(): number {
    if (this.lastBootFailureAt === null) return 0;
    const remainingMs = this.lastBootFailureAt + BOOT_FAILURE_BACKOFF_MS - Date.now();
    return remainingMs > 0 ? Math.ceil(remainingMs / 1000) : 0;
  }

  private resetRuntimeState(): void {
    this.cachedToken = null;
    this.tokenPromise = null;
    this.bootPromise = null;
    this.lastBootFailureAt = null;
    this.lastForcedTokenRefresh = null;
    this.vmStateCheck = null;
  }

  private async provisionNewMicroVm(env: EnvRecord): Promise<ActiveVm> {
    if (env.microvmId) {
      // The recorded MicroVM is past its lifetime; if it cannot be terminated now, the sweep retries.
      const expired = env.microvmId;
      await this.aws.terminateMicroVm(expired).catch((err) => {
        console.error(`[env ${this.envId}] TerminateMicrovm(${expired}) failed:`, err);
        this.store.enqueueCleanup(this.envId, "microvm", expired, Date.now() + CLEANUP_RETRY_DELAY_MS);
      });
    }
    this.cachedToken = null;

    const started = await this.aws.runMicroVm({
      imageIdentifier: env.imageIdentifier,
      imageVersion: env.imageVersion,
      maxIdleDurationSeconds: MAX_IDLE_DURATION_SECONDS,
      autoResumeEnabled: true,
      suspendedDurationSeconds: SUSPENDED_DURATION_SECONDS,
      maximumDurationInSeconds: MAX_VM_DURATION_SECONDS,
      executionRoleArn: this.options.executionRoleArn,
      egressNetworkConnectors: this.options.egressNetworkConnectors,
      shellIngress: this.options.shellIngress,
      // Idempotency token prevents duplicate MicroVMs when the HTTP client retries 5xx/429.
      clientToken: randomUUID(),
    });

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
        this.store.enqueueCleanup(this.envId, "microvm", vm.microvmId, Date.now() + CLEANUP_RETRY_DELAY_MS);
        this.runInBackground(
          this.exclusive(() => this.processCleanups({ microvmIds: [vm.microvmId], imageIdentifiers: [] })).then(
            () => {},
            (cleanupErr) => console.error(`[env ${this.envId}] failed MicroVM cleanup failed:`, cleanupErr)
          )
        );
        throw err;
      }
    }

    // The environment was re-registered or destroyed while RunMicrovm was in flight: this VM runs
    // the wrong image (or none should run at all), so queue it for termination and report the boot stale.
    if (!this.store.setVm(this.envId, env.generation, vm)) {
      this.store.enqueueCleanup(this.envId, "microvm", vm.microvmId, Date.now() + CLEANUP_RETRY_DELAY_MS);
      this.runInBackground(
        this.exclusive(() => this.processCleanups({ microvmIds: [vm.microvmId], imageIdentifiers: [] })).then(
          () => {},
          (err) => console.error(`[env ${this.envId}] stale MicroVM cleanup failed:`, err)
        )
      );
      throw new StaleBootError();
    }
    return vm;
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

  private invalidateVm(deadMicrovmId: string): void {
    if (this.cachedToken?.microvmId === deadMicrovmId) this.cachedToken = null;
    if (this.tokenPromise?.microvmId === deadMicrovmId) this.tokenPromise = null;
    this.store.clearVm(this.envId, deadMicrovmId);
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
    const queued = this.store.listCleanups(this.envId);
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
        this.store.removeCleanup(this.envId, "microvm", id);
        terminated.push(id);
      } catch (err) {
        console.error(`[env ${this.envId}] TerminateMicrovm(${id}) failed:`, err);
        this.store.setCleanupRetryAt(this.envId, "microvm", id, Date.now() + CLEANUP_RETRY_DELAY_MS);
      }
    }

    if (imageIdentifiers.length > 0) {
      await this.waitForTermination(terminated);
    }
    for (const id of imageIdentifiers) {
      // A registration waiting in the queue will cancel this deletion when it runs.
      if (this.registrationIntents.has(id)) continue;
      if (this.store.getEnv(this.envId)?.imageIdentifier === id) {
        this.store.removeCleanup(this.envId, "image", id);
        continue;
      }
      const promise = this.aws.deleteMicroVmImage(id);
      this.imageDeletionInFlight = { imageIdentifier: id, promise };
      try {
        await promise;
        this.store.removeCleanup(this.envId, "image", id);
      } catch (err) {
        console.error(`[env ${this.envId}] DeleteMicrovmImage(${id}) failed:`, err);
        this.store.setCleanupRetryAt(this.envId, "image", id, Date.now() + CLEANUP_RETRY_DELAY_MS);
      } finally {
        if (this.imageDeletionInFlight?.promise === promise) this.imageDeletionInFlight = null;
      }
    }

    const remaining = this.store.listCleanups(this.envId);
    const pending: PendingCleanup = {
      microvmIds: remaining.filter((c) => c.kind === "microvm").map((c) => c.resourceId),
      imageIdentifiers: remaining
        .filter((c) => c.kind === "image" && !this.registrationIntents.has(c.resourceId))
        .map((c) => c.resourceId),
    };
    return pending.microvmIds.length > 0 || pending.imageIdentifiers.length > 0 ? pending : null;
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
  private known(envId: string): boolean {
    return this.store.getEnv(envId) !== undefined || this.store.listCleanups(envId).length > 0;
  }

  register(envId: string, imageIdentifier: string, imageVersion?: string): Promise<void> {
    return this.env(envId).register(imageIdentifier, imageVersion);
  }

  destroy(envId: string): Promise<void> {
    return this.env(envId).destroy();
  }

  status(envId: string): EnvStatus {
    // Unknown ids are answered without keeping an object around for them.
    const env =
      this.active.get(envId) ?? new PreviewEnvironment(envId, this.store, this.aws, this.options);
    return env.status();
  }

  /** Registered environments (most recently registered first), then those still being destroyed. */
  list(): EnvStatus[] {
    return [
      ...this.store.listEnvs().map((env) => this.status(env.envId)),
      ...this.store.destroyingEnvIds().map((envId) => this.status(envId)),
    ];
  }

  serve<T extends UpstreamResult>(
    envId: string,
    request: ServeRequest,
    forward: (target: UpstreamTarget) => Promise<T>
  ): Promise<ServeOutcome<T>> {
    if (!this.active.has(envId) && !this.store.getEnv(envId)) {
      return Promise.resolve({ kind: "not-registered" });
    }
    return this.env(envId).serve(request, forward);
  }

  /**
   * Destroy environments whose idle TTL has passed and retry cleanups that are due.
   * One failing environment never stops the others.
   */
  async sweep(now = Date.now()): Promise<void> {
    await Promise.all(
      this.store.dueEnvIds(now).map(async (envId) => {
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

    for (const [envId, env] of this.active) {
      if (env.idle && !this.known(envId)) {
        this.active.delete(envId);
      }
    }
  }

  /** Resolves once background work of every environment has finished. */
  async settled(): Promise<void> {
    await Promise.all([...this.active.values()].map((env) => env.settled()));
  }
}
