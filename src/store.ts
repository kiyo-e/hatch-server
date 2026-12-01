export interface EnvMetadata {
  title?: string;
  branch?: string;
  commitSha?: string;
  sourceUrl?: string;
  author?: string;
}

export type DestroyReason = "api" | "admin" | "zombie";

export interface EnvRecord {
  envId: string;
  imageIdentifier: string;
  imageVersion?: string;
  /** Changes on every registration or VM reset; a boot that started under an older generation is discarded. */
  generation: string;
  /** Idle environments are destroyed after this time (epoch ms). */
  zombieAt: number;
  microvmId?: string;
  endpointUrl?: string;
  vmCreatedAt?: number;
  metadata?: EnvMetadata;
  /** Every Config Var, readable or secret. */
  configVars?: Record<string, string>;
  /** The names in configVars whose values are write-only (never returned by the API or the admin UI). */
  secretKeys?: string[];
  /** First registration (epoch ms). */
  registeredAt: number;
  /** Latest registration (epoch ms). */
  updatedAt: number;
}

export type CleanupKind = "microvm" | "image" | "webhook";

/** An AWS resource or webhook delivery that still has to be completed. */
export interface CleanupRecord {
  envId: string;
  kind: CleanupKind;
  resourceId: string;
  retryAt: number;
}

export interface RegisterEnvParams {
  envId: string;
  imageIdentifier: string;
  imageVersion?: string;
  generation: string;
  zombieAt: number;
  now: number;
  cleanupRetryAt: number;
  metadata?: EnvMetadata;
  /** Replaces every Config Var when given; left as they are when omitted. */
  configVars?: Record<string, string>;
  /** Which of configVars are secrets. Only read together with configVars. */
  secretKeys?: readonly string[];
}

export interface VmRecord {
  microvmId: string;
  endpointUrl: string;
  createdAt: number;
}

export interface DestroyEnvOptions {
  enqueueWebhook?: {
    reason: DestroyReason;
    destroyedAt: number;
  };
}

export function applyConfigPatch(
  current: Record<string, string> | undefined,
  patch: Record<string, string | null>
): Record<string, string> {
  const next: Record<string, string> = { ...(current ?? {}) };
  for (const [key, value] of Object.entries(patch)) {
    if (value === null) {
      delete next[key];
    } else {
      next[key] = value;
    }
  }
  return next;
}

/**
 * The secret names after a patch: a key that is set takes the kind it is set with, a removed key
 * is forgotten, and keys the patch does not mention keep their kind.
 */
export function applySecretKeys(
  current: readonly string[] | undefined,
  patch: Record<string, string | null>,
  patchSecretKeys: readonly string[]
): string[] {
  const next = new Set(current ?? []);
  for (const [key, value] of Object.entries(patch)) {
    if (value !== null && patchSecretKeys.includes(key)) {
      next.add(key);
    } else {
      next.delete(key);
    }
  }
  return [...next].sort();
}

/** The column value for a set of secret names: only names that have a value, or NULL for none. */
export function secretKeysJson(configVars: Record<string, string> | undefined, secretKeys: readonly string[] | undefined): string | null {
  const kept = [...new Set(secretKeys ?? [])].filter((key) => configVars !== undefined && key in configVars).sort();
  return kept.length > 0 ? JSON.stringify(kept) : null;
}

export function buildDestroyWebhookPayload(
  envId: string,
  current: Pick<EnvRecord, "imageIdentifier" | "imageVersion" | "metadata">,
  enqueueWebhook: { reason: DestroyReason; destroyedAt: number }
): string {
  return JSON.stringify({
    event: "env.destroyed",
    envId,
    reason: enqueueWebhook.reason,
    destroyedAt: new Date(enqueueWebhook.destroyedAt).toISOString(),
    imageIdentifier: current.imageIdentifier,
    ...(current.imageVersion ? { imageVersion: current.imageVersion } : {}),
    ...(current.metadata ? { metadata: current.metadata } : {}),
  });
}

/**
 * All persistent state: the registered environments and the AWS resources still waiting to be
 * deleted. Everything else hatch knows is safe to lose on restart.
 *
 * Each method is one atomic change: an environment and its pending cleanups can never be observed
 * half-updated. Methods are asynchronous so that the state can live in a database server; callers
 * must expect other work to run between two calls.
 */
export interface Store {
  close(): Promise<void>;

  getEnv(envId: string): Promise<EnvRecord | undefined>;

  /** Registered environments, most recently registered first. */
  listEnvs(): Promise<EnvRecord[]>;

  /**
   * Point an environment at a new image. The previous MicroVM (if any) is queued for termination
   * and a pending deletion of the image being registered is cancelled.
   */
  registerEnv(params: RegisterEnvParams): Promise<{ previousMicrovmId?: string }>;

  /**
   * Record a freshly booted MicroVM, unless the environment was re-registered or destroyed meanwhile.
   * Resolves with false when the boot is stale.
   */
  setVm(envId: string, generation: string, vm: VmRecord): Promise<boolean>;

  /** Forget a dead MicroVM, unless the environment already points at a different one. */
  clearVm(envId: string, microvmId: string): Promise<void>;

  /**
   * Reset the running MicroVM and bump generation so the next request boots a fresh VM.
   * Returns undefined when the environment is not registered.
   */
  resetVm(envId: string, generation: string, cleanupRetryAt: number): Promise<{ previousMicrovmId?: string } | undefined>;

  /**
   * Merge runtime config var overrides, bump generation, and clear any running MicroVM.
   * The keys of the patch listed in `patchSecretKeys` are stored as secrets, the others as readable.
   * Returns undefined when the environment is not registered.
   */
  patchConfigVars(
    envId: string,
    patch: Record<string, string | null>,
    generation: string,
    now: number,
    cleanupRetryAt: number,
    patchSecretKeys?: readonly string[]
  ): Promise<{ configVars: Record<string, string>; secretKeys: string[]; previousMicrovmId?: string } | undefined>;

  /**
   * Remove an environment and queue its MicroVM, image, and optional teardown webhook.
   * Resolves with false when the environment was not registered.
   */
  destroyEnv(envId: string, cleanupRetryAt: number, options?: DestroyEnvOptions): Promise<boolean>;

  /** Queue a resource for deletion (keeps the existing retry time if it is already queued). */
  enqueueCleanup(envId: string, kind: CleanupKind, resourceId: string, retryAt: number): Promise<void>;

  /** Pending deletions of one environment: MicroVMs first, then images, then webhooks, each in the order queued. */
  listCleanups(envId: string): Promise<CleanupRecord[]>;

  removeCleanup(envId: string, kind: CleanupKind, resourceId: string): Promise<void>;

  setCleanupRetryAt(envId: string, kind: CleanupKind, resourceId: string, retryAt: number): Promise<void>;

  /** Environments with an expired idle TTL or a cleanup whose retry time has come. */
  dueEnvIds(now: number): Promise<string[]>;

  /** Environments that are gone but still have resources waiting to be deleted. */
  destroyingEnvIds(): Promise<string[]>;
}

/** Where the state is kept, without credentials: for the startup log. */
export function describeStore(config: { databasePath: string; databaseUrl?: string }): string {
  if (!config.databaseUrl) return `sqlite ${config.databasePath}`;
  try {
    const url = new URL(config.databaseUrl);
    return `postgres ${url.host}${url.pathname}`;
  } catch {
    return "postgres";
  }
}

/** Open the store the configuration asks for: PostgreSQL when DATABASE_URL is set, otherwise the SQLite file. */
export async function openStore(config: { databasePath: string; databaseUrl?: string }): Promise<Store> {
  // Loaded on demand, so that only the database in use has to be available.
  if (config.databaseUrl) {
    const { PostgresStore } = await import("./store-postgres.ts");
    return PostgresStore.open(config.databaseUrl);
  }
  const { SqliteStore } = await import("./store-sqlite.ts");
  return new SqliteStore(config.databasePath);
}
