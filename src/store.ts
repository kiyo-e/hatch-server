import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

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

interface EnvRow {
  env_id: string;
  image_identifier: string;
  image_version: string | null;
  generation: string;
  zombie_at: number;
  microvm_id: string | null;
  endpoint_url: string | null;
  vm_created_at: number | null;
  registered_at: number;
  updated_at: number;
}

interface CleanupRow {
  env_id: string;
  kind: CleanupKind;
  resource_id: string;
  retry_at: number;
}

const SCHEMA_VERSION = 1;

const SCHEMA = `
CREATE TABLE envs (
  env_id TEXT PRIMARY KEY,
  image_identifier TEXT NOT NULL,
  image_version TEXT,
  generation TEXT NOT NULL,
  zombie_at INTEGER NOT NULL,
  microvm_id TEXT,
  endpoint_url TEXT,
  vm_created_at INTEGER,
  registered_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
) STRICT;

CREATE TABLE cleanups (
  env_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('microvm', 'image')),
  resource_id TEXT NOT NULL,
  retry_at INTEGER NOT NULL,
  PRIMARY KEY (env_id, kind, resource_id)
) STRICT;

CREATE INDEX envs_zombie_at ON envs (zombie_at);
CREATE INDEX cleanups_retry_at ON cleanups (retry_at);
`;

function toEnv(row: EnvRow): EnvRecord {
  return {
    envId: row.env_id,
    imageIdentifier: row.image_identifier,
    imageVersion: row.image_version ?? undefined,
    generation: row.generation,
    zombieAt: row.zombie_at,
    microvmId: row.microvm_id ?? undefined,
    endpointUrl: row.endpoint_url ?? undefined,
    vmCreatedAt: row.vm_created_at ?? undefined,
    registeredAt: row.registered_at,
    updatedAt: row.updated_at,
  };
}

function toCleanup(row: CleanupRow): CleanupRecord {
  return { envId: row.env_id, kind: row.kind, resourceId: row.resource_id, retryAt: row.retry_at };
}

/**
 * All persistent state, in one SQLite database.
 *
 * Every method is synchronous and each multi-statement change runs in one transaction, so an
 * environment and its pending cleanups can never be observed half-updated.
 */
export class Store {
  private readonly db: DatabaseSync;

  constructor(path: string) {
    if (path !== ":memory:") {
      mkdirSync(dirname(path), { recursive: true });
    }
    this.db = new DatabaseSync(path);
    this.db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000;");
    this.migrate();
  }

  close(): void {
    this.db.close();
  }

  private migrate(): void {
    const { user_version: version } = this.db.prepare("PRAGMA user_version").get() as { user_version: number };
    if (version > SCHEMA_VERSION) {
      throw new Error(`Database schema version ${version} is newer than this build supports (${SCHEMA_VERSION})`);
    }
    if (version === 0) {
      this.transaction(() => {
        this.db.exec(SCHEMA);
        this.db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
      });
    }
  }

  private transaction<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  getEnv(envId: string): EnvRecord | undefined {
    const row = this.db.prepare("SELECT * FROM envs WHERE env_id = ?").get(envId) as EnvRow | undefined;
    return row ? toEnv(row) : undefined;
  }

  /** Registered environments, most recently registered first. */
  listEnvs(): EnvRecord[] {
    const rows = this.db.prepare("SELECT * FROM envs ORDER BY updated_at DESC, env_id").all() as unknown as EnvRow[];
    return rows.map(toEnv);
  }

  /**
   * Point an environment at a new image. The previous MicroVM (if any) is queued for termination and
   * a pending deletion of the image being registered is cancelled, all in one transaction.
   */
  registerEnv(params: {
    envId: string;
    imageIdentifier: string;
    imageVersion?: string;
    generation: string;
    zombieAt: number;
    now: number;
    cleanupRetryAt: number;
  }): { previousMicrovmId?: string } {
    return this.transaction(() => {
      const previous = this.getEnv(params.envId);
      if (previous?.microvmId) {
        this.insertCleanup(params.envId, "microvm", previous.microvmId, params.cleanupRetryAt);
      }
      this.db
        .prepare(
          `INSERT INTO envs (env_id, image_identifier, image_version, generation, zombie_at, registered_at, updated_at)
           VALUES (:envId, :imageIdentifier, :imageVersion, :generation, :zombieAt, :now, :now)
           ON CONFLICT (env_id) DO UPDATE SET
             image_identifier = excluded.image_identifier,
             image_version = excluded.image_version,
             generation = excluded.generation,
             zombie_at = excluded.zombie_at,
             microvm_id = NULL,
             endpoint_url = NULL,
             vm_created_at = NULL,
             updated_at = excluded.updated_at`
        )
        .run({
          envId: params.envId,
          imageIdentifier: params.imageIdentifier,
          imageVersion: params.imageVersion ?? null,
          generation: params.generation,
          zombieAt: params.zombieAt,
          now: params.now,
        });
      this.removeCleanup(params.envId, "image", params.imageIdentifier);
      return { previousMicrovmId: previous?.microvmId };
    });
  }

  /**
   * Record a freshly booted MicroVM, unless the environment was re-registered or destroyed meanwhile.
   * Returns false when the boot is stale.
   */
  setVm(
    envId: string,
    generation: string,
    vm: { microvmId: string; endpointUrl: string; createdAt: number }
  ): boolean {
    const result = this.db
      .prepare(
        `UPDATE envs SET microvm_id = ?, endpoint_url = ?, vm_created_at = ?
         WHERE env_id = ? AND generation = ?`
      )
      .run(vm.microvmId, vm.endpointUrl, vm.createdAt, envId, generation);
    return result.changes === 1;
  }

  /** Forget a dead MicroVM, unless the environment already points at a different one. */
  clearVm(envId: string, microvmId: string): void {
    this.db
      .prepare(
        `UPDATE envs SET microvm_id = NULL, endpoint_url = NULL, vm_created_at = NULL
         WHERE env_id = ? AND microvm_id = ?`
      )
      .run(envId, microvmId);
  }

  /**
   * Remove an environment and queue its MicroVM and image for deletion in one transaction.
   * Returns false when the environment was not registered.
   */
  destroyEnv(envId: string, cleanupRetryAt: number): boolean {
    return this.transaction(() => {
      const current = this.getEnv(envId);
      if (!current) return false;
      if (current.microvmId) {
        this.insertCleanup(envId, "microvm", current.microvmId, cleanupRetryAt);
      }
      this.insertCleanup(envId, "image", current.imageIdentifier, cleanupRetryAt);
      this.db.prepare("DELETE FROM envs WHERE env_id = ?").run(envId);
      return true;
    });
  }

  private insertCleanup(envId: string, kind: CleanupKind, resourceId: string, retryAt: number): void {
    this.db
      .prepare(
        `INSERT INTO cleanups (env_id, kind, resource_id, retry_at) VALUES (?, ?, ?, ?)
         ON CONFLICT (env_id, kind, resource_id) DO NOTHING`
      )
      .run(envId, kind, resourceId, retryAt);
  }

  /** Queue a resource for deletion (keeps the existing retry time if it is already queued). */
  enqueueCleanup(envId: string, kind: CleanupKind, resourceId: string, retryAt: number): void {
    this.insertCleanup(envId, kind, resourceId, retryAt);
  }

  listCleanups(envId: string): CleanupRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM cleanups WHERE env_id = ? ORDER BY kind DESC, rowid")
      .all(envId) as unknown as CleanupRow[];
    return rows.map(toCleanup);
  }

  hasCleanup(envId: string, kind: CleanupKind, resourceId: string): boolean {
    return (
      this.db
        .prepare("SELECT 1 FROM cleanups WHERE env_id = ? AND kind = ? AND resource_id = ?")
        .get(envId, kind, resourceId) !== undefined
    );
  }

  removeCleanup(envId: string, kind: CleanupKind, resourceId: string): void {
    this.db
      .prepare("DELETE FROM cleanups WHERE env_id = ? AND kind = ? AND resource_id = ?")
      .run(envId, kind, resourceId);
  }

  setCleanupRetryAt(envId: string, kind: CleanupKind, resourceId: string, retryAt: number): void {
    this.db
      .prepare("UPDATE cleanups SET retry_at = ? WHERE env_id = ? AND kind = ? AND resource_id = ?")
      .run(retryAt, envId, kind, resourceId);
  }

  /** Environments with an expired idle TTL or a cleanup whose retry time has come. */
  dueEnvIds(now: number): string[] {
    const rows = this.db
      .prepare(
        `SELECT env_id FROM envs WHERE zombie_at <= :now
         UNION
         SELECT env_id FROM cleanups WHERE retry_at <= :now`
      )
      .all({ now }) as unknown as Array<{ env_id: string }>;
    return rows.map((row) => row.env_id);
  }

  /** Environments that are gone but still have resources waiting to be deleted. */
  destroyingEnvIds(): string[] {
    const rows = this.db
      .prepare(
        `SELECT DISTINCT env_id FROM cleanups
         WHERE env_id NOT IN (SELECT env_id FROM envs) ORDER BY env_id`
      )
      .all() as unknown as Array<{ env_id: string }>;
    return rows.map((row) => row.env_id);
  }
}
