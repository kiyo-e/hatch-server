import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { CleanupKind, CleanupRecord, EnvRecord, RegisterEnvParams, Store, VmRecord } from "./store.ts";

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
 * The state in one SQLite file on local disk (or in memory for tests): the default store.
 *
 * SQLite itself is synchronous, so each method runs to completion in one step and each
 * multi-statement change runs in one transaction.
 */
export class SqliteStore implements Store {
  private readonly db: DatabaseSync;

  constructor(path: string) {
    if (path !== ":memory:") {
      mkdirSync(dirname(path), { recursive: true });
    }
    this.db = new DatabaseSync(path);
    this.db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000;");
    this.migrate();
  }

  async close(): Promise<void> {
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

  async getEnv(envId: string): Promise<EnvRecord | undefined> {
    return this.readEnv(envId);
  }

  private readEnv(envId: string): EnvRecord | undefined {
    const row = this.db.prepare("SELECT * FROM envs WHERE env_id = ?").get(envId) as EnvRow | undefined;
    return row ? toEnv(row) : undefined;
  }

  async listEnvs(): Promise<EnvRecord[]> {
    const rows = this.db.prepare("SELECT * FROM envs ORDER BY updated_at DESC, env_id").all() as unknown as EnvRow[];
    return rows.map(toEnv);
  }

  async registerEnv(params: RegisterEnvParams): Promise<{ previousMicrovmId?: string }> {
    return this.transaction(() => {
      const previous = this.readEnv(params.envId);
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
      this.deleteCleanup(params.envId, "image", params.imageIdentifier);
      return { previousMicrovmId: previous?.microvmId };
    });
  }

  async setVm(envId: string, generation: string, vm: VmRecord): Promise<boolean> {
    const result = this.db
      .prepare(
        `UPDATE envs SET microvm_id = ?, endpoint_url = ?, vm_created_at = ?
         WHERE env_id = ? AND generation = ?`
      )
      .run(vm.microvmId, vm.endpointUrl, vm.createdAt, envId, generation);
    return result.changes === 1;
  }

  async clearVm(envId: string, microvmId: string): Promise<void> {
    this.db
      .prepare(
        `UPDATE envs SET microvm_id = NULL, endpoint_url = NULL, vm_created_at = NULL
         WHERE env_id = ? AND microvm_id = ?`
      )
      .run(envId, microvmId);
  }

  async destroyEnv(envId: string, cleanupRetryAt: number): Promise<boolean> {
    return this.transaction(() => {
      const current = this.readEnv(envId);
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

  async enqueueCleanup(envId: string, kind: CleanupKind, resourceId: string, retryAt: number): Promise<void> {
    this.insertCleanup(envId, kind, resourceId, retryAt);
  }

  async listCleanups(envId: string): Promise<CleanupRecord[]> {
    const rows = this.db
      .prepare("SELECT * FROM cleanups WHERE env_id = ? ORDER BY kind DESC, rowid")
      .all(envId) as unknown as CleanupRow[];
    return rows.map(toCleanup);
  }

  async removeCleanup(envId: string, kind: CleanupKind, resourceId: string): Promise<void> {
    this.deleteCleanup(envId, kind, resourceId);
  }

  private deleteCleanup(envId: string, kind: CleanupKind, resourceId: string): void {
    this.db
      .prepare("DELETE FROM cleanups WHERE env_id = ? AND kind = ? AND resource_id = ?")
      .run(envId, kind, resourceId);
  }

  async setCleanupRetryAt(envId: string, kind: CleanupKind, resourceId: string, retryAt: number): Promise<void> {
    this.db
      .prepare("UPDATE cleanups SET retry_at = ? WHERE env_id = ? AND kind = ? AND resource_id = ?")
      .run(retryAt, envId, kind, resourceId);
  }

  async dueEnvIds(now: number): Promise<string[]> {
    const rows = this.db
      .prepare(
        `SELECT env_id FROM envs WHERE zombie_at <= :now
         UNION
         SELECT env_id FROM cleanups WHERE retry_at <= :now`
      )
      .all({ now }) as unknown as Array<{ env_id: string }>;
    return rows.map((row) => row.env_id);
  }

  async destroyingEnvIds(): Promise<string[]> {
    const rows = this.db
      .prepare(
        `SELECT DISTINCT env_id FROM cleanups
         WHERE env_id NOT IN (SELECT env_id FROM envs) ORDER BY env_id`
      )
      .all() as unknown as Array<{ env_id: string }>;
    return rows.map((row) => row.env_id);
  }
}
