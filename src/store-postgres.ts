import pg from "pg";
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

/** Columns as PostgreSQL returns them: BIGINT arrives as a string. */
interface EnvRow {
  env_id: string;
  image_identifier: string;
  image_version: string | null;
  generation: string;
  zombie_at: string;
  microvm_id: string | null;
  endpoint_url: string | null;
  vm_created_at: string | null;
  metadata_json: string | null;
  config_json: string | null;
  secret_keys_json: string | null;
  registered_at: string;
  updated_at: string;
}

interface CleanupRow {
  env_id: string;
  kind: CleanupKind;
  resource_id: string;
  retry_at: string;
}

const SCHEMA_VERSION = 3;

// The tables carry a prefix so that the store can share a database with an application.
// Times are epoch milliseconds, as in the SQLite store.
const SCHEMA = `
CREATE TABLE hatch_envs (
  env_id TEXT PRIMARY KEY,
  image_identifier TEXT NOT NULL,
  image_version TEXT,
  generation TEXT NOT NULL,
  zombie_at BIGINT NOT NULL,
  microvm_id TEXT,
  endpoint_url TEXT,
  vm_created_at BIGINT,
  metadata_json TEXT,
  config_json TEXT,
  secret_keys_json TEXT,
  registered_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL
);

CREATE TABLE hatch_cleanups (
  seq BIGINT GENERATED ALWAYS AS IDENTITY,
  env_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('microvm', 'image', 'webhook')),
  resource_id TEXT NOT NULL,
  retry_at BIGINT NOT NULL,
  PRIMARY KEY (env_id, kind, resource_id)
);

CREATE INDEX hatch_envs_zombie_at ON hatch_envs (zombie_at);
CREATE INDEX hatch_cleanups_retry_at ON hatch_cleanups (retry_at);
`;

/** Serializes schema setup between processes that start at the same moment (an arbitrary constant). */
const MIGRATION_LOCK_KEY = 4_841_440;

const POOL_SIZE = 10;
const CONNECT_TIMEOUT_MS = 5_000;
/** A query stuck behind a lock or a dead network path fails instead of holding its request forever. */
const STATEMENT_TIMEOUT_MS = 10_000;

function toEnv(row: EnvRow): EnvRecord {
  const metadata = row.metadata_json !== null ? (JSON.parse(row.metadata_json) as EnvMetadata) : undefined;
  const configVars = row.config_json !== null ? (JSON.parse(row.config_json) as Record<string, string>) : undefined;
  return {
    envId: row.env_id,
    imageIdentifier: row.image_identifier,
    imageVersion: row.image_version ?? undefined,
    generation: row.generation,
    zombieAt: Number(row.zombie_at),
    microvmId: row.microvm_id ?? undefined,
    endpointUrl: row.endpoint_url ?? undefined,
    vmCreatedAt: row.vm_created_at === null ? undefined : Number(row.vm_created_at),
    ...(metadata !== undefined ? { metadata } : {}),
    ...(configVars !== undefined ? { configVars } : {}),
    ...(row.secret_keys_json !== null ? { secretKeys: JSON.parse(row.secret_keys_json) as string[] } : {}),
    registeredAt: Number(row.registered_at),
    updatedAt: Number(row.updated_at),
  };
}

function toCleanup(row: CleanupRow): CleanupRecord {
  return { envId: row.env_id, kind: row.kind, resourceId: row.resource_id, retryAt: Number(row.retry_at) };
}

const INSERT_CLEANUP = `
  INSERT INTO hatch_cleanups (env_id, kind, resource_id, retry_at) VALUES ($1, $2, $3, $4)
  ON CONFLICT (env_id, kind, resource_id) DO NOTHING`;

/** Anything a query can be sent on: the pool, or the one connection a transaction runs on. */
type Queryable = Pick<pg.Pool, "query">;

/**
 * The state in a PostgreSQL database, for running hatch where it has no disk of its own.
 *
 * Only one hatch process may use a database at a time, exactly as with the SQLite file: duplicate
 * boots are prevented inside the process, not by the database.
 */
export class PostgresStore implements Store {
  private readonly pool: pg.Pool;

  private constructor(pool: pg.Pool) {
    this.pool = pool;
  }

  /** Connect, and create the tables on first use. Rejects when the database cannot be reached. */
  static async open(connectionString: string): Promise<PostgresStore> {
    const pool = new pg.Pool({
      connectionString,
      max: POOL_SIZE,
      connectionTimeoutMillis: CONNECT_TIMEOUT_MS,
      statement_timeout: STATEMENT_TIMEOUT_MS,
    });
    // A connection that breaks while it sits idle in the pool is replaced on the next query.
    pool.on("error", (err) => console.error("[store] idle PostgreSQL connection failed:", err.message));
    const store = new PostgresStore(pool);
    try {
      await store.migrate();
    } catch (err) {
      await pool.end().catch(() => {});
      throw new Error(`Cannot open the PostgreSQL database: ${err instanceof Error ? err.message : String(err)}`, {
        cause: err,
      });
    }
    return store;
  }

  async close(): Promise<void> {
    await this.pool.end();
  }

  private async migrate(): Promise<void> {
    await this.transaction(async (db) => {
      await db.query("SELECT pg_advisory_xact_lock($1)", [MIGRATION_LOCK_KEY]);
      await db.query("CREATE TABLE IF NOT EXISTS hatch_schema_version (version INTEGER NOT NULL)");
      const { rows } = await db.query<{ version: number }>("SELECT version FROM hatch_schema_version");
      let version = rows[0]?.version ?? 0;
      if (version > SCHEMA_VERSION) {
        throw new Error(`Database schema version ${version} is newer than this build supports (${SCHEMA_VERSION})`);
      }
      if (version === 0) {
        await db.query(SCHEMA);
        await db.query("INSERT INTO hatch_schema_version (version) VALUES ($1)", [SCHEMA_VERSION]);
        version = SCHEMA_VERSION;
      }
      if (version === 1) {
        await db.query("ALTER TABLE hatch_envs ADD COLUMN metadata_json TEXT, ADD COLUMN config_json TEXT");
        const { rows: checks } = await db.query<{ conname: string }>(
          `SELECT conname FROM pg_constraint
           WHERE conrelid = 'hatch_cleanups'::regclass AND contype = 'c'`
        );
        for (const { conname } of checks) {
          await db.query(`ALTER TABLE hatch_cleanups DROP CONSTRAINT "${conname.replaceAll('"', '""')}"`);
        }
        await db.query(
          "ALTER TABLE hatch_cleanups ADD CONSTRAINT hatch_cleanups_kind_check CHECK (kind IN ('microvm', 'image', 'webhook'))"
        );
        version = 2;
      }
      if (version === 2) {
        // Config Vars stored before there were two kinds could not be read back in the version
        // before this one, so they all become secrets.
        await db.query("ALTER TABLE hatch_envs ADD COLUMN secret_keys_json TEXT");
        await db.query(
          `UPDATE hatch_envs
           SET secret_keys_json = (
             SELECT json_agg(k ORDER BY k COLLATE "C")::text FROM json_object_keys(hatch_envs.config_json::json) AS k
           )
           WHERE config_json IS NOT NULL`
        );
        await db.query("UPDATE hatch_schema_version SET version = $1", [SCHEMA_VERSION]);
      }
    });
  }

  /** Run `fn` in one transaction on one connection. */
  private async transaction<T>(fn: (db: Queryable) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    let failed = false;
    // A connection that is lost while checked out reports it as an "error" event, and an event
    // nobody listens to ends the process. The query in flight rejects on its own.
    const onConnectionError = () => {
      failed = true;
    };
    client.on("error", onConnectionError);
    try {
      await client.query("BEGIN");
      const result = await fn(client);
      await client.query("COMMIT");
      return result;
    } catch (err) {
      failed = true;
      await client.query("ROLLBACK").catch(() => {});
      throw err;
    } finally {
      client.removeListener("error", onConnectionError);
      // After a failure the connection may be in an unknown state, so it is closed, not reused.
      client.release(failed);
    }
  }

  async getEnv(envId: string): Promise<EnvRecord | undefined> {
    const { rows } = await this.pool.query<EnvRow>("SELECT * FROM hatch_envs WHERE env_id = $1", [envId]);
    return rows[0] ? toEnv(rows[0]) : undefined;
  }

  async listEnvs(): Promise<EnvRecord[]> {
    const { rows } = await this.pool.query<EnvRow>(
      `SELECT * FROM hatch_envs ORDER BY updated_at DESC, env_id COLLATE "C"`
    );
    return rows.map(toEnv);
  }

  async registerEnv(params: RegisterEnvParams): Promise<{ previousMicrovmId?: string }> {
    return this.transaction(async (db) => {
      // Locking the row makes a concurrent setVm() either commit before this read, so its MicroVM is
      // queued here, or wait and then find the generation changed. It cannot slip in between.
      const { rows } = await db.query<{ microvm_id: string | null }>(
        "SELECT microvm_id FROM hatch_envs WHERE env_id = $1 FOR UPDATE",
        [params.envId]
      );
      const previousMicrovmId = rows[0]?.microvm_id ?? undefined;
      if (previousMicrovmId) {
        await db.query(INSERT_CLEANUP, [params.envId, "microvm", previousMicrovmId, params.cleanupRetryAt]);
      }
      const metadataJson = params.metadata ? JSON.stringify(params.metadata) : null;
      const hasConfigVars = params.configVars !== undefined;
      const configJson =
        params.configVars && Object.keys(params.configVars).length > 0 ? JSON.stringify(params.configVars) : null;
      const secretJson = secretKeysJson(params.configVars, params.secretKeys);
      await db.query(
        `INSERT INTO hatch_envs (
           env_id, image_identifier, image_version, generation, zombie_at,
           metadata_json, config_json, registered_at, updated_at, secret_keys_json
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $8, $10)
         ON CONFLICT (env_id) DO UPDATE SET
           image_identifier = excluded.image_identifier,
           image_version = excluded.image_version,
           generation = excluded.generation,
           zombie_at = excluded.zombie_at,
           microvm_id = NULL,
           endpoint_url = NULL,
           vm_created_at = NULL,
           metadata_json = excluded.metadata_json,
           config_json = CASE WHEN $9 THEN excluded.config_json ELSE hatch_envs.config_json END,
           secret_keys_json = CASE WHEN $9 THEN excluded.secret_keys_json ELSE hatch_envs.secret_keys_json END,
           updated_at = excluded.updated_at`,
        [
          params.envId,
          params.imageIdentifier,
          params.imageVersion ?? null,
          params.generation,
          params.zombieAt,
          metadataJson,
          configJson,
          params.now,
          hasConfigVars,
          secretJson,
        ]
      );
      await db.query("DELETE FROM hatch_cleanups WHERE env_id = $1 AND kind = 'image' AND resource_id = $2", [
        params.envId,
        params.imageIdentifier,
      ]);
      return { previousMicrovmId };
    });
  }

  async setVm(envId: string, generation: string, vm: VmRecord): Promise<boolean> {
    const result = await this.pool.query(
      `UPDATE hatch_envs SET microvm_id = $1, endpoint_url = $2, vm_created_at = $3
       WHERE env_id = $4 AND generation = $5`,
      [vm.microvmId, vm.endpointUrl, vm.createdAt, envId, generation]
    );
    return result.rowCount === 1;
  }

  async clearVm(envId: string, microvmId: string): Promise<void> {
    await this.pool.query(
      `UPDATE hatch_envs SET microvm_id = NULL, endpoint_url = NULL, vm_created_at = NULL
       WHERE env_id = $1 AND microvm_id = $2`,
      [envId, microvmId]
    );
  }

  async resetVm(
    envId: string,
    generation: string,
    cleanupRetryAt: number
  ): Promise<{ previousMicrovmId?: string } | undefined> {
    return this.transaction(async (db) => {
      const { rows } = await db.query<{ microvm_id: string | null }>(
        "SELECT microvm_id FROM hatch_envs WHERE env_id = $1 FOR UPDATE",
        [envId]
      );
      const current = rows[0];
      if (!current) return undefined;
      const previousMicrovmId = current.microvm_id ?? undefined;
      if (previousMicrovmId) {
        await db.query(INSERT_CLEANUP, [envId, "microvm", previousMicrovmId, cleanupRetryAt]);
      }
      await db.query(
        `UPDATE hatch_envs SET generation = $1, microvm_id = NULL, endpoint_url = NULL, vm_created_at = NULL
         WHERE env_id = $2`,
        [generation, envId]
      );
      return { previousMicrovmId };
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
    return this.transaction(async (db) => {
      const { rows } = await db.query<{ microvm_id: string | null; config_json: string | null; secret_keys_json: string | null }>(
        "SELECT microvm_id, config_json, secret_keys_json FROM hatch_envs WHERE env_id = $1 FOR UPDATE",
        [envId]
      );
      const current = rows[0];
      if (!current) return undefined;
      const currentConfig = current.config_json !== null ? (JSON.parse(current.config_json) as Record<string, string>) : undefined;
      const next = applyConfigPatch(currentConfig, patch);
      const configJson = Object.keys(next).length > 0 ? JSON.stringify(next) : null;
      const currentSecretKeys = current.secret_keys_json !== null ? (JSON.parse(current.secret_keys_json) as string[]) : undefined;
      const secretKeys = applySecretKeys(currentSecretKeys, patch, patchSecretKeys);
      const previousMicrovmId = current.microvm_id ?? undefined;
      if (previousMicrovmId) {
        await db.query(INSERT_CLEANUP, [envId, "microvm", previousMicrovmId, cleanupRetryAt]);
      }
      await db.query(
        `UPDATE hatch_envs
         SET config_json = $1, generation = $2, updated_at = $3, secret_keys_json = $5,
             microvm_id = NULL, endpoint_url = NULL, vm_created_at = NULL
         WHERE env_id = $4`,
        [configJson, generation, now, envId, secretKeysJson(next, secretKeys)]
      );
      return { configVars: next, secretKeys, previousMicrovmId };
    });
  }

  async destroyEnv(envId: string, cleanupRetryAt: number, options?: DestroyEnvOptions): Promise<boolean> {
    return this.transaction(async (db) => {
      // Deleting first takes the row lock, for the same reason as in registerEnv().
      const { rows } = await db.query<{
        microvm_id: string | null;
        image_identifier: string;
        image_version: string | null;
        metadata_json: string | null;
      }>(
        "DELETE FROM hatch_envs WHERE env_id = $1 RETURNING microvm_id, image_identifier, image_version, metadata_json",
        [envId]
      );
      const current = rows[0];
      if (!current) return false;
      if (current.microvm_id) {
        await db.query(INSERT_CLEANUP, [envId, "microvm", current.microvm_id, cleanupRetryAt]);
      }
      await db.query(INSERT_CLEANUP, [envId, "image", current.image_identifier, cleanupRetryAt]);
      if (options?.enqueueWebhook) {
        const metadata = current.metadata_json !== null ? (JSON.parse(current.metadata_json) as EnvMetadata) : undefined;
        await db.query(INSERT_CLEANUP, [
          envId,
          "webhook",
          buildDestroyWebhookPayload(
            envId,
            {
              imageIdentifier: current.image_identifier,
              imageVersion: current.image_version ?? undefined,
              metadata,
            },
            options.enqueueWebhook
          ),
          cleanupRetryAt,
        ]);
      }
      return true;
    });
  }

  async enqueueCleanup(envId: string, kind: CleanupKind, resourceId: string, retryAt: number): Promise<void> {
    await this.pool.query(INSERT_CLEANUP, [envId, kind, resourceId, retryAt]);
  }

  async listCleanups(envId: string): Promise<CleanupRecord[]> {
    const { rows } = await this.pool.query<CleanupRow>(
      `SELECT * FROM hatch_cleanups WHERE env_id = $1
       ORDER BY CASE kind WHEN 'microvm' THEN 0 WHEN 'image' THEN 1 ELSE 2 END, seq`,
      [envId]
    );
    return rows.map(toCleanup);
  }

  async removeCleanup(envId: string, kind: CleanupKind, resourceId: string): Promise<void> {
    await this.pool.query("DELETE FROM hatch_cleanups WHERE env_id = $1 AND kind = $2 AND resource_id = $3", [
      envId,
      kind,
      resourceId,
    ]);
  }

  async setCleanupRetryAt(envId: string, kind: CleanupKind, resourceId: string, retryAt: number): Promise<void> {
    await this.pool.query(
      "UPDATE hatch_cleanups SET retry_at = $1 WHERE env_id = $2 AND kind = $3 AND resource_id = $4",
      [retryAt, envId, kind, resourceId]
    );
  }

  async dueEnvIds(now: number): Promise<string[]> {
    const { rows } = await this.pool.query<{ env_id: string }>(
      `SELECT env_id FROM hatch_envs WHERE zombie_at <= $1
       UNION
       SELECT env_id FROM hatch_cleanups WHERE retry_at <= $1`,
      [now]
    );
    return rows.map((row) => row.env_id);
  }

  async destroyingEnvIds(): Promise<string[]> {
    const { rows } = await this.pool.query<{ env_id: string }>(
      `SELECT env_id FROM hatch_cleanups c
       WHERE NOT EXISTS (SELECT 1 FROM hatch_envs e WHERE e.env_id = c.env_id)
       GROUP BY env_id ORDER BY env_id COLLATE "C"`
    );
    return rows.map((row) => row.env_id);
  }
}
