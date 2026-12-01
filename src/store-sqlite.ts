import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  applyConfigPatch,
  applySecretKeys,
  secretKeysJson,
  buildDestroyWebhookPayload,
  type CleanupKind,
  type CleanupRecord,
  type DestroyEnvOptions,
  type EnvMetadata,
  type EnvRecord,
  type RegisterEnvParams,
  type Store,
  type VmRecord,
} from "./store.ts";

interface EnvRow {
  env_id: string;
  image_identifier: string;
  image_version: string | null;
  generation: string;
  zombie_at: number;
  microvm_id: string | null;
  endpoint_url: string | null;
  vm_created_at: number | null;
  metadata_json: string | null;
  config_json: string | null;
  secret_keys_json: string | null;
  registered_at: number;
  updated_at: number;
}

interface CleanupRow {
  env_id: string;
  kind: CleanupKind;
  resource_id: string;
  retry_at: number;
}

const SCHEMA_VERSION = 3;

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
  metadata_json TEXT,
  config_json TEXT,
  secret_keys_json TEXT,
  registered_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
) STRICT;

CREATE TABLE cleanups (
  env_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('microvm', 'image', 'webhook')),
  resource_id TEXT NOT NULL,
  retry_at INTEGER NOT NULL,
  PRIMARY KEY (env_id, kind, resource_id)
) STRICT;

CREATE INDEX envs_zombie_at ON envs (zombie_at);
CREATE INDEX cleanups_retry_at ON cleanups (retry_at);
`;

const MIGRATE_V1_TO_V2 = `
ALTER TABLE envs ADD COLUMN metadata_json TEXT;
ALTER TABLE envs ADD COLUMN config_json TEXT;

CREATE TABLE cleanups_v2 (
  env_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('microvm', 'image', 'webhook')),
  resource_id TEXT NOT NULL,
  retry_at INTEGER NOT NULL,
  PRIMARY KEY (env_id, kind, resource_id)
) STRICT;

INSERT INTO cleanups_v2 (env_id, kind, resource_id, retry_at)
  SELECT env_id, kind, resource_id, retry_at FROM cleanups;

DROP TABLE cleanups;
ALTER TABLE cleanups_v2 RENAME TO cleanups;
CREATE INDEX cleanups_retry_at ON cleanups (retry_at);
`;

// Config Vars stored before there were two kinds could not be read back in the version before
// this one, so they all become secrets.
const MIGRATE_V2_TO_V3 = `
ALTER TABLE envs ADD COLUMN secret_keys_json TEXT;
UPDATE envs
  SET secret_keys_json = (SELECT json_group_array(key) FROM (SELECT key FROM json_each(envs.config_json) ORDER BY key))
  WHERE config_json IS NOT NULL;
`;

function toEnv(row: EnvRow): EnvRecord {
  const metadata = row.metadata_json !== null ? (JSON.parse(row.metadata_json) as EnvMetadata) : undefined;
  const configVars = row.config_json !== null ? (JSON.parse(row.config_json) as Record<string, string>) : undefined;
  return {
    envId: row.env_id,
    imageIdentifier: row.image_identifier,
    imageVersion: row.image_version ?? undefined,
    generation: row.generation,
    zombieAt: row.zombie_at,
    microvmId: row.microvm_id ?? undefined,
    endpointUrl: row.endpoint_url ?? undefined,
    vmCreatedAt: row.vm_created_at ?? undefined,
    ...(metadata !== undefined ? { metadata } : {}),
    ...(configVars !== undefined ? { configVars } : {}),
    ...(row.secret_keys_json !== null ? { secretKeys: JSON.parse(row.secret_keys_json) as string[] } : {}),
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
    } else if (version < SCHEMA_VERSION) {
      this.transaction(() => {
        if (version === 1) this.db.exec(MIGRATE_V1_TO_V2);
        this.db.exec(MIGRATE_V2_TO_V3);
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
      const metadataJson = params.metadata ? JSON.stringify(params.metadata) : null;
      const hasConfigVars = params.configVars !== undefined;
      const configJson =
        params.configVars && Object.keys(params.configVars).length > 0 ? JSON.stringify(params.configVars) : null;
      const secretJson = secretKeysJson(params.configVars, params.secretKeys);
      this.db
        .prepare(
          `INSERT INTO envs (
             env_id, image_identifier, image_version, generation, zombie_at,
             metadata_json, config_json, secret_keys_json, registered_at, updated_at
           )
           VALUES (
             :envId, :imageIdentifier, :imageVersion, :generation, :zombieAt,
             :metadataJson, :configJson, :secretJson, :now, :now
           )
           ON CONFLICT (env_id) DO UPDATE SET
             image_identifier = excluded.image_identifier,
             image_version = excluded.image_version,
             generation = excluded.generation,
             zombie_at = excluded.zombie_at,
             microvm_id = NULL,
             endpoint_url = NULL,
             vm_created_at = NULL,
             metadata_json = excluded.metadata_json,
             config_json = CASE WHEN :hasConfigVars = 1 THEN excluded.config_json ELSE envs.config_json END,
             secret_keys_json = CASE WHEN :hasConfigVars = 1 THEN excluded.secret_keys_json ELSE envs.secret_keys_json END,
             updated_at = excluded.updated_at`
        )
        .run({
          envId: params.envId,
          imageIdentifier: params.imageIdentifier,
          imageVersion: params.imageVersion ?? null,
          generation: params.generation,
          zombieAt: params.zombieAt,
          metadataJson,
          configJson,
          secretJson,
          hasConfigVars: hasConfigVars ? 1 : 0,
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

  async resetVm(
    envId: string,
    generation: string,
    cleanupRetryAt: number
  ): Promise<{ previousMicrovmId?: string } | undefined> {
    return this.transaction(() => {
      const current = this.readEnv(envId);
      if (!current) return undefined;
      if (current.microvmId) {
        this.insertCleanup(envId, "microvm", current.microvmId, cleanupRetryAt);
      }
      this.db
        .prepare(
          `UPDATE envs SET generation = ?, microvm_id = NULL, endpoint_url = NULL, vm_created_at = NULL
           WHERE env_id = ?`
        )
        .run(generation, envId);
      return { previousMicrovmId: current.microvmId };
    });
  }

  async patchConfigVars(
    envId: string,
    patch: Record<string, string | null>,
    generation: string,
    now: number,
    cleanupRetryAt: number,
    patchSecretKeys: readonly string[] = []
  ): Promise<{ configVars: Record<string, string>; secretKeys: string[]; previousMicrovmId?: string } | undefined> {
    return this.transaction(() => {
      const current = this.readEnv(envId);
      if (!current) return undefined;
      const next = applyConfigPatch(current.configVars, patch);
      const configJson = Object.keys(next).length > 0 ? JSON.stringify(next) : null;
      const secretKeys = applySecretKeys(current.secretKeys, patch, patchSecretKeys);
      if (current.microvmId) {
        this.insertCleanup(envId, "microvm", current.microvmId, cleanupRetryAt);
      }
      this.db
        .prepare(
          `UPDATE envs
           SET config_json = ?, secret_keys_json = ?, generation = ?, updated_at = ?,
               microvm_id = NULL, endpoint_url = NULL, vm_created_at = NULL
           WHERE env_id = ?`
        )
        .run(configJson, secretKeysJson(next, secretKeys), generation, now, envId);
      return { configVars: next, secretKeys, previousMicrovmId: current.microvmId };
    });
  }

  async destroyEnv(envId: string, cleanupRetryAt: number, options?: DestroyEnvOptions): Promise<boolean> {
    return this.transaction(() => {
      const current = this.readEnv(envId);
      if (!current) return false;
      if (current.microvmId) {
        this.insertCleanup(envId, "microvm", current.microvmId, cleanupRetryAt);
      }
      this.insertCleanup(envId, "image", current.imageIdentifier, cleanupRetryAt);
      if (options?.enqueueWebhook) {
        this.insertCleanup(
          envId,
          "webhook",
          buildDestroyWebhookPayload(envId, current, options.enqueueWebhook),
          cleanupRetryAt
        );
      }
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
      .prepare(
        `SELECT * FROM cleanups WHERE env_id = ?
         ORDER BY CASE kind WHEN 'microvm' THEN 0 WHEN 'image' THEN 1 ELSE 2 END, rowid`
      )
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
