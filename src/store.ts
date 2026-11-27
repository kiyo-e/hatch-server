export interface EnvRecord {
  envId: string;
  imageIdentifier: string;
  imageVersion?: string;
  /** Changes on every registration; a boot that started under an older generation is discarded. */
  generation: string;
  /** Idle environments are destroyed after this time (epoch ms). */
  zombieAt: number;
  microvmId?: string;
  endpointUrl?: string;
  vmCreatedAt?: number;
  /** First registration (epoch ms). */
  registeredAt: number;
  /** Latest registration (epoch ms). */
  updatedAt: number;
}

export type CleanupKind = "microvm" | "image";

/** An AWS resource that still has to be terminated or deleted. */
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
}

export interface VmRecord {
  microvmId: string;
  endpointUrl: string;
  createdAt: number;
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
   * Remove an environment and queue its MicroVM and image for deletion.
   * Resolves with false when the environment was not registered.
   */
  destroyEnv(envId: string, cleanupRetryAt: number): Promise<boolean>;

  /** Queue a resource for deletion (keeps the existing retry time if it is already queued). */
  enqueueCleanup(envId: string, kind: CleanupKind, resourceId: string, retryAt: number): Promise<void>;

  /** Pending deletions of one environment: MicroVMs first, then images, each in the order queued. */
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
