import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { SqliteStore } from "../src/store-sqlite.ts";
import { PostgresStore } from "../src/store-postgres.ts";
import { STORES, TEST_DATABASE_URL, createPostgresSchema } from "./helpers/stores.mjs";

// The same expectations for every store implementation. PostgreSQL takes part when
// TEST_DATABASE_URL points at a server the tests may create schemas in.

const HOUR = 60 * 60 * 1000;
const T0 = 1_800_000_000_000;

const registration = (overrides = {}) => ({
  envId: "pr-1",
  imageIdentifier: "img-a",
  generation: "gen-1",
  zombieAt: T0 + 14 * 24 * HOUR,
  now: T0,
  cleanupRetryAt: T0 + 10 * 60 * 1000,
  ...overrides,
});
const vm = (id, createdAt = T0 + 1000) => ({ microvmId: id, endpointUrl: `https://${id}.example`, createdAt });

if (!TEST_DATABASE_URL) {
  test("postgres store", { skip: "set TEST_DATABASE_URL to run the store tests against PostgreSQL" }, () => {});
}

for (const { name, open } of STORES) {
  /** A test with an empty database of its own: `db.connect()` opens a store on it. */
  const storeTest = (title, fn) =>
    test(`${name} store: ${title}`, async (t) => {
      const db = await open();
      const stores = [];
      const connect = async () => {
        const store = await db.connect();
        stores.push(store);
        return store;
      };
      t.after(async () => {
        for (const store of stores) await store.close().catch(() => {});
        await db.dispose();
      });
      await fn(await connect(), { connect, query: db.query });
    });

  storeTest("a registration is read back with numbers for times and nothing for what is not set", async (store) => {
    assert.equal(await store.getEnv("pr-1"), undefined);
    assert.deepEqual(await store.registerEnv(registration({ imageVersion: "3" })), { previousMicrovmId: undefined });
    assert.deepEqual(await store.getEnv("pr-1"), {
      envId: "pr-1",
      imageIdentifier: "img-a",
      imageVersion: "3",
      generation: "gen-1",
      zombieAt: T0 + 14 * 24 * HOUR,
      microvmId: undefined,
      endpointUrl: undefined,
      vmCreatedAt: undefined,
      registeredAt: T0,
      updatedAt: T0,
    });

    assert.equal(await store.setVm("pr-1", "gen-1", vm("mvm-1")), true);
    const env = await store.getEnv("pr-1");
    assert.deepEqual([env.microvmId, env.endpointUrl, env.vmCreatedAt], ["mvm-1", "https://mvm-1.example", T0 + 1000]);
    // Epoch milliseconds stay numbers, so that adding to them adds instead of concatenating.
    assert.equal(env.vmCreatedAt + 1, T0 + 1001);
    assert.equal(typeof env.zombieAt, "number");
  });

  storeTest("registering again replaces the image, forgets the MicroVM and queues it for termination", async (store) => {
    await store.registerEnv(registration());
    await store.setVm("pr-1", "gen-1", vm("mvm-1"));
    await store.enqueueCleanup("pr-1", "image", "img-b", T0);

    const again = registration({ imageIdentifier: "img-b", generation: "gen-2", now: T0 + HOUR, zombieAt: T0 + 2 * HOUR });
    assert.deepEqual(await store.registerEnv(again), { previousMicrovmId: "mvm-1" });

    const env = await store.getEnv("pr-1");
    assert.deepEqual(
      [env.imageIdentifier, env.imageVersion, env.generation, env.microvmId, env.endpointUrl, env.vmCreatedAt],
      ["img-b", undefined, "gen-2", undefined, undefined, undefined]
    );
    assert.deepEqual([env.registeredAt, env.updatedAt, env.zombieAt], [T0, T0 + HOUR, T0 + 2 * HOUR]);
    // The old MicroVM is queued, and the pending deletion of the image now in use is cancelled.
    assert.deepEqual(await store.listCleanups("pr-1"), [
      { envId: "pr-1", kind: "microvm", resourceId: "mvm-1", retryAt: T0 + 10 * 60 * 1000 },
    ]);
  });

  storeTest("a MicroVM is recorded only for the current registration and forgotten only by its own id", async (store) => {
    assert.equal(await store.setVm("pr-1", "gen-1", vm("mvm-0")), false);
    await store.registerEnv(registration());
    assert.equal(await store.setVm("pr-1", "gen-0", vm("mvm-stale")), false);
    assert.equal((await store.getEnv("pr-1")).microvmId, undefined);

    assert.equal(await store.setVm("pr-1", "gen-1", vm("mvm-1")), true);
    await store.clearVm("pr-1", "mvm-other");
    assert.equal((await store.getEnv("pr-1")).microvmId, "mvm-1");
    await store.clearVm("pr-1", "mvm-1");
    const env = await store.getEnv("pr-1");
    assert.deepEqual([env.microvmId, env.endpointUrl, env.vmCreatedAt], [undefined, undefined, undefined]);
  });

  storeTest("destroying removes the environment and queues its MicroVM and image", async (store) => {
    assert.equal(await store.destroyEnv("pr-1", T0), false);
    await store.registerEnv(registration());
    await store.setVm("pr-1", "gen-1", vm("mvm-1"));

    assert.equal(await store.destroyEnv("pr-1", T0 + 5), true);
    assert.equal(await store.getEnv("pr-1"), undefined);
    assert.deepEqual(await store.listCleanups("pr-1"), [
      { envId: "pr-1", kind: "microvm", resourceId: "mvm-1", retryAt: T0 + 5 },
      { envId: "pr-1", kind: "image", resourceId: "img-a", retryAt: T0 + 5 },
    ]);
    assert.equal(await store.destroyEnv("pr-1", T0), false);
  });

  storeTest("cleanups come back MicroVMs first, then images, each in the order queued", async (store) => {
    await store.enqueueCleanup("pr-1", "image", "img-z", T0);
    await store.enqueueCleanup("pr-1", "microvm", "mvm-b", T0);
    await store.enqueueCleanup("pr-1", "image", "img-a", T0);
    await store.enqueueCleanup("pr-1", "microvm", "mvm-a", T0);
    await store.enqueueCleanup("pr-2", "microvm", "mvm-other", T0);
    const ids = async () => (await store.listCleanups("pr-1")).map((c) => c.resourceId);
    assert.deepEqual(await ids(), ["mvm-b", "mvm-a", "img-z", "img-a"]);

    // Queuing again keeps the first retry time; changing and removing address one entry.
    await store.enqueueCleanup("pr-1", "image", "img-z", T0 + 999);
    await store.setCleanupRetryAt("pr-1", "microvm", "mvm-a", T0 + 7);
    await store.removeCleanup("pr-1", "microvm", "mvm-b");
    assert.deepEqual(await store.listCleanups("pr-1"), [
      { envId: "pr-1", kind: "microvm", resourceId: "mvm-a", retryAt: T0 + 7 },
      { envId: "pr-1", kind: "image", resourceId: "img-z", retryAt: T0 },
      { envId: "pr-1", kind: "image", resourceId: "img-a", retryAt: T0 },
    ]);
    assert.deepEqual((await store.listCleanups("pr-2")).map((c) => c.resourceId), ["mvm-other"]);
  });

  storeTest("lists environments newest first, and separately those that are gone but not cleaned up", async (store) => {
    await store.registerEnv(registration({ envId: "pr-b", now: T0 }));
    await store.registerEnv(registration({ envId: "pr-a", now: T0 }));
    await store.registerEnv(registration({ envId: "pr-c", now: T0 + 1 }));
    await store.registerEnv(registration({ envId: "pr-gone-2" }));
    await store.registerEnv(registration({ envId: "pr-gone-1" }));
    await store.destroyEnv("pr-gone-2", T0);
    await store.destroyEnv("pr-gone-1", T0);
    await store.enqueueCleanup("pr-a", "microvm", "mvm-old", T0);

    assert.deepEqual((await store.listEnvs()).map((env) => env.envId), ["pr-c", "pr-a", "pr-b"]);
    assert.deepEqual(await store.destroyingEnvIds(), ["pr-gone-1", "pr-gone-2"]);
  });

  storeTest("finds the environments that are due: idle for too long, or with a cleanup to retry", async (store) => {
    await store.registerEnv(registration({ envId: "pr-idle", zombieAt: T0 + 10 }));
    await store.registerEnv(registration({ envId: "pr-fresh", zombieAt: T0 + 1000 }));
    await store.registerEnv(registration({ envId: "pr-both", zombieAt: T0 + 10 }));
    await store.enqueueCleanup("pr-both", "microvm", "mvm-1", T0 + 10);
    await store.enqueueCleanup("pr-gone", "image", "img-1", T0 + 20);
    await store.enqueueCleanup("pr-later", "image", "img-2", T0 + 1000);

    const due = async (now) => (await store.dueEnvIds(now)).sort();
    assert.deepEqual(await due(T0 + 9), []);
    assert.deepEqual(await due(T0 + 10), ["pr-both", "pr-idle"]);
    assert.deepEqual(await due(T0 + 20), ["pr-both", "pr-gone", "pr-idle"]);
  });

  storeTest("what is stored is still there when the database is opened again", async (store, { connect }) => {
    await store.registerEnv(registration());
    await store.setVm("pr-1", "gen-1", vm("mvm-1"));
    await store.enqueueCleanup("pr-1", "image", "img-old", T0);
    await store.close();

    const reopened = await connect();
    assert.equal((await reopened.getEnv("pr-1")).microvmId, "mvm-1");
    assert.deepEqual((await reopened.listCleanups("pr-1")).map((c) => c.resourceId), ["img-old"]);
  });

  // A boot records its MicroVM without waiting for registrations and destroys, so the two can reach
  // the store at the same moment. Whatever the order, the MicroVM must end up somewhere hatch will
  // find it: on the environment, or in the cleanup queue. Otherwise it would run until its time limit.
  storeTest("a MicroVM recorded while its environment is registered again or destroyed is never lost", async (store) => {
    const rounds = Array.from({ length: 40 }, (_, i) => ({ envId: `pr-${i}`, microvmId: `mvm-${i}`, destroy: i % 2 === 1 }));
    for (const { envId } of rounds) await store.registerEnv(registration({ envId }));

    await Promise.all(
      rounds.map(async ({ envId, microvmId, destroy }) => {
        const [recorded] = await Promise.all([
          store.setVm(envId, "gen-1", vm(microvmId)),
          destroy ? store.destroyEnv(envId, T0) : store.registerEnv(registration({ envId, generation: "gen-2" })),
        ]);
        const env = await store.getEnv(envId);
        const queued = (await store.listCleanups(envId)).some((c) => c.kind === "microvm" && c.resourceId === microvmId);
        // The environment has moved on, so it never points at the MicroVM of the old registration.
        assert.equal(env?.microvmId, undefined, envId);
        // Recorded means queued for termination; not recorded means the caller gets rid of it.
        assert.equal(queued, recorded, `${envId}: recorded=${recorded} queued=${queued}`);
      })
    );
  });

  storeTest("metadata and configVars roundtrip, and omitted configVars preserves existing overrides on re-register", async (store) => {
    const metadata = {
      title: "Add feature X",
      branch: "feat/x",
      commitSha: "abcdef1",
      sourceUrl: "https://github.com/org/repo/pull/1",
      author: "alice",
    };
    await store.registerEnv(registration({ metadata, configVars: { FOO: "bar", BAZ: "1" } }));
    const first = await store.getEnv("pr-1");
    assert.deepEqual(first.metadata, metadata);
    assert.deepEqual(first.configVars, { FOO: "bar", BAZ: "1" });

    // Re-registering without configVars preserves existing overrides, while replacing metadata.
    await store.registerEnv(registration({ imageIdentifier: "img-b", generation: "gen-2", now: T0 + 100 }));
    const second = await store.getEnv("pr-1");
    assert.equal(second.metadata, undefined);
    assert.deepEqual(second.configVars, { FOO: "bar", BAZ: "1" });

    // Passing empty configVars clears them.
    await store.registerEnv(registration({ imageIdentifier: "img-c", generation: "gen-3", configVars: {}, now: T0 + 200 }));
    const third = await store.getEnv("pr-1");
    assert.equal(third.configVars, undefined);
  });

  storeTest("resetVm bumps generation, clears MicroVM, and queues previousMicrovmId", async (store) => {
    assert.equal(await store.resetVm("pr-1", "gen-2", T0 + 10), undefined);
    await store.registerEnv(registration());
    assert.deepEqual(await store.resetVm("pr-1", "gen-2", T0 + 10), { previousMicrovmId: undefined });
    assert.equal((await store.getEnv("pr-1")).generation, "gen-2");
    assert.deepEqual(await store.listCleanups("pr-1"), []);

    await store.setVm("pr-1", "gen-2", vm("mvm-1"));
    assert.deepEqual(await store.resetVm("pr-1", "gen-3", T0 + 20), { previousMicrovmId: "mvm-1" });
    const env = await store.getEnv("pr-1");
    assert.equal(env.generation, "gen-3");
    assert.equal(env.microvmId, undefined);
    assert.equal(env.endpointUrl, undefined);
    assert.equal(env.vmCreatedAt, undefined);
    assert.deepEqual(await store.listCleanups("pr-1"), [
      { envId: "pr-1", kind: "microvm", resourceId: "mvm-1", retryAt: T0 + 20 },
    ]);
  });

  storeTest("patchConfigVars merges, deletes on null, clears empty object, bumps generation, and queues running VM", async (store) => {
    assert.equal(await store.patchConfigVars("pr-1", { A: "1" }, "gen-2", T0 + 5, T0 + 10), undefined);
    await store.registerEnv(registration());
    await store.setVm("pr-1", "gen-1", vm("mvm-1"));

    const res1 = await store.patchConfigVars("pr-1", { A: "1", B: "2" }, "gen-2", T0 + 50, T0 + 100);
    assert.deepEqual(res1, { configVars: { A: "1", B: "2" }, secretKeys: [], previousMicrovmId: "mvm-1" });
    const env1 = await store.getEnv("pr-1");
    assert.deepEqual(env1.configVars, { A: "1", B: "2" });
    assert.equal(env1.generation, "gen-2");
    assert.equal(env1.updatedAt, T0 + 50);
    assert.equal(env1.microvmId, undefined);

    const res2 = await store.patchConfigVars("pr-1", { A: null, B: "3" }, "gen-3", T0 + 60, T0 + 100);
    assert.deepEqual(res2, { configVars: { B: "3" }, secretKeys: [], previousMicrovmId: undefined });

    const res3 = await store.patchConfigVars("pr-1", { B: null }, "gen-4", T0 + 70, T0 + 100);
    assert.deepEqual(res3, { configVars: {}, secretKeys: [], previousMicrovmId: undefined });
    assert.equal((await store.getEnv("pr-1")).configVars, undefined);
  });

  storeTest("secret keys: a set key takes the kind it is set with, a removed key is forgotten, the rest keep theirs", async (store) => {
    await store.registerEnv(registration({ configVars: { PLAIN: "p", TOKEN: "t" }, secretKeys: ["TOKEN", "NOT_SET"] }));
    // Only names that have a value are kept.
    assert.deepEqual((await store.getEnv("pr-1")).secretKeys, ["TOKEN"]);

    // PLAIN becomes a secret, TOKEN is replaced as a readable var, NEW is added as a secret.
    const res = await store.patchConfigVars(
      "pr-1",
      { PLAIN: "p2", TOKEN: "t2", NEW: "n" },
      "gen-2",
      T0 + 10,
      T0 + 20,
      ["PLAIN", "NEW"]
    );
    assert.deepEqual(res.secretKeys, ["NEW", "PLAIN"]);

    // Keys the patch does not mention keep their kind; a removed secret is forgotten.
    const res2 = await store.patchConfigVars("pr-1", { OTHER: "o", NEW: null }, "gen-3", T0 + 30, T0 + 40);
    assert.deepEqual(res2.secretKeys, ["PLAIN"]);
    const env = await store.getEnv("pr-1");
    assert.deepEqual(env.configVars, { PLAIN: "p2", TOKEN: "t2", OTHER: "o" });
    assert.deepEqual(env.secretKeys, ["PLAIN"]);

    // Re-registering without Config Vars keeps both; with them, both are replaced.
    await store.registerEnv(registration({ generation: "gen-4", now: T0 + 50 }));
    assert.deepEqual((await store.getEnv("pr-1")).secretKeys, ["PLAIN"]);
    await store.registerEnv(registration({ generation: "gen-5", now: T0 + 60, configVars: { ONLY: "1" } }));
    const replaced = await store.getEnv("pr-1");
    assert.deepEqual(replaced.configVars, { ONLY: "1" });
    assert.equal(replaced.secretKeys, undefined);
  });

  storeTest("destroyEnv with enqueueWebhook queues webhook payload and cleanups order microvm -> image -> webhook", async (store) => {
    const metadata = { title: "PR 1", branch: "feat/a" };
    await store.registerEnv(registration({ imageVersion: "7", metadata }));
    await store.setVm("pr-1", "gen-1", vm("mvm-1"));

    // Enqueue in reverse order too via enqueueCleanup to verify ordering independent of insertion order.
    await store.enqueueCleanup("pr-1", "webhook", '{"dummy":1}', T0);
    await store.destroyEnv("pr-1", T0 + 5, { enqueueWebhook: { reason: "admin", destroyedAt: T0 + 2 } });
    const cleanups = await store.listCleanups("pr-1");
    assert.deepEqual(
      cleanups.map((c) => c.kind),
      ["microvm", "image", "webhook", "webhook"]
    );
    assert.equal(cleanups[0].resourceId, "mvm-1");
    assert.equal(cleanups[1].resourceId, "img-a");
    assert.equal(cleanups[2].resourceId, '{"dummy":1}');
    assert.deepEqual(JSON.parse(cleanups[3].resourceId), {
      event: "env.destroyed",
      envId: "pr-1",
      reason: "admin",
      destroyedAt: new Date(T0 + 2).toISOString(),
      imageIdentifier: "img-a",
      imageVersion: "7",
      metadata,
    });
  });

  if (name === "postgres") {
    storeTest("refuses a database written by a newer version", async (store, { connect, query }) => {
      await query("UPDATE $schema.hatch_schema_version SET version = 99");
      await assert.rejects(connect(), /schema version 99 is newer than this build supports/);
    });

    storeTest("a connection lost in the middle of a change fails that change and nothing else", async (store, { query }) => {
      await store.registerEnv(registration());
      // Another session holds the row, so the registration waits inside its transaction.
      await query("BEGIN");
      await query("SELECT 1 FROM $schema.hatch_envs WHERE env_id = 'pr-1' FOR UPDATE");
      const waiting = store.registerEnv(registration({ generation: "gen-2" }));
      const outcome = waiting.then(() => "stored", (err) => err.message);

      // Cut the waiting connection, as a database failover or a dropped network path would.
      let cut = 0;
      for (let attempt = 0; cut === 0 && attempt < 100; attempt++) {
        await new Promise((resolve) => setTimeout(resolve, 20));
        const { rows } = await query(
          `SELECT count(pg_terminate_backend(pid))::int AS cut FROM pg_stat_activity
           WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE '%hatch_envs%FOR UPDATE%'`
        );
        cut = rows[0].cut;
      }
      assert.equal(cut, 1);
      assert.match(await outcome, /terminat/i);
      await query("ROLLBACK");

      // Nothing was changed, the process is still here, and the store works on a new connection.
      assert.equal((await store.getEnv("pr-1")).generation, "gen-1");
      await store.registerEnv(registration({ generation: "gen-3" }));
      assert.equal((await store.getEnv("pr-1")).generation, "gen-3");
    });

    storeTest("leaves other tables in the same database alone", async (store, { connect, query }) => {
      await query("CREATE TABLE $schema.envs (id INTEGER)");
      await store.registerEnv(registration());
      await (await connect()).registerEnv(registration({ envId: "pr-2" }));
      assert.equal((await query("SELECT count(*)::int AS n FROM $schema.envs")).rows[0].n, 0);
      assert.equal((await query("SELECT count(*)::int AS n FROM $schema.hatch_envs")).rows[0].n, 2);
    });
  }
}

test("sqlite store: migrates schema v1 to v2 preserving existing rows and allowing webhooks", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "hatch-v1-"));
  const dbPath = join(dir, "hatch.db");
  t.after(() => rm(dir, { recursive: true, force: true }));

  const legacy = new DatabaseSync(dbPath);
  legacy.exec(`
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
    INSERT INTO envs (env_id, image_identifier, image_version, generation, zombie_at, registered_at, updated_at)
      VALUES ('pr-1', 'img-1', '2', 'gen-1', ${T0 + 1000}, ${T0}, ${T0});
    INSERT INTO cleanups (env_id, kind, resource_id, retry_at)
      VALUES ('pr-gone', 'image', 'img-old', ${T0});
    PRAGMA user_version = 1;
  `);
  legacy.close();

  const store = new SqliteStore(dbPath);
  t.after(() => store.close());

  const env = await store.getEnv("pr-1");
  assert.equal(env.imageIdentifier, "img-1");
  assert.equal(env.metadata, undefined);
  assert.equal(env.configVars, undefined);
  assert.deepEqual((await store.listCleanups("pr-gone")).map((c) => c.resourceId), ["img-old"]);

  await store.enqueueCleanup("pr-gone", "webhook", '{"event":"env.destroyed"}', T0);
  await store.patchConfigVars("pr-1", { LOG_LEVEL: "debug" }, "gen-2", T0 + 10, T0 + 20);
  assert.deepEqual((await store.getEnv("pr-1")).configVars, { LOG_LEVEL: "debug" });
});

test("sqlite store: migrating schema v2 to v3 turns the Config Vars stored so far into secrets", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "hatch-v2-"));
  const dbPath = join(dir, "hatch.db");
  t.after(() => rm(dir, { recursive: true, force: true }));

  const legacy = new DatabaseSync(dbPath);
  legacy.exec(`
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
    INSERT INTO envs (env_id, image_identifier, generation, zombie_at, config_json, registered_at, updated_at)
      VALUES ('pr-1', 'img-1', 'gen-1', ${T0 + 1000}, '{"ZED":"z","DATABASE_URL":"postgres://x"}', ${T0}, ${T0}),
             ('pr-2', 'img-2', 'gen-1', ${T0 + 1000}, NULL, ${T0}, ${T0});
    PRAGMA user_version = 2;
  `);
  legacy.close();

  const store = new SqliteStore(dbPath);
  t.after(() => store.close());

  const env = await store.getEnv("pr-1");
  assert.deepEqual(env.configVars, { ZED: "z", DATABASE_URL: "postgres://x" });
  assert.deepEqual(env.secretKeys, ["DATABASE_URL", "ZED"]);
  assert.equal((await store.getEnv("pr-2")).secretKeys, undefined);
});

if (TEST_DATABASE_URL) {
  test("postgres store: migrating schema v2 to v3 turns the Config Vars stored so far into secrets", async (t) => {
    const schema = await createPostgresSchema();
    t.after(() => schema.drop());

    await schema.query(`
      CREATE TABLE $schema.hatch_schema_version (version INTEGER NOT NULL);
      INSERT INTO $schema.hatch_schema_version (version) VALUES (2);
      CREATE TABLE $schema.hatch_envs (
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
        registered_at BIGINT NOT NULL,
        updated_at BIGINT NOT NULL
      );
      CREATE TABLE $schema.hatch_cleanups (
        seq BIGINT GENERATED ALWAYS AS IDENTITY,
        env_id TEXT NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('microvm', 'image', 'webhook')),
        resource_id TEXT NOT NULL,
        retry_at BIGINT NOT NULL,
        PRIMARY KEY (env_id, kind, resource_id)
      );
      INSERT INTO $schema.hatch_envs (env_id, image_identifier, generation, zombie_at, config_json, registered_at, updated_at)
        VALUES ('pr-1', 'img-1', 'gen-1', ${T0 + 1000}, '{"ZED":"z","DATABASE_URL":"postgres://x"}', ${T0}, ${T0}),
               ('pr-2', 'img-2', 'gen-1', ${T0 + 1000}, NULL, ${T0}, ${T0});
    `);

    const store = await PostgresStore.open(schema.url);
    t.after(() => store.close());

    assert.equal((await schema.query("SELECT version FROM $schema.hatch_schema_version")).rows[0].version, 3);
    const env = await store.getEnv("pr-1");
    assert.deepEqual(env.configVars, { ZED: "z", DATABASE_URL: "postgres://x" });
    assert.deepEqual(env.secretKeys, ["DATABASE_URL", "ZED"]);
    assert.equal((await store.getEnv("pr-2")).secretKeys, undefined);
  });

  test("postgres store: migrates schema v1 to v2 preserving existing rows and allowing webhooks", async (t) => {
    const schema = await createPostgresSchema();
    t.after(() => schema.drop());

    await schema.query(`
      CREATE TABLE $schema.hatch_schema_version (version INTEGER NOT NULL);
      INSERT INTO $schema.hatch_schema_version (version) VALUES (1);
      CREATE TABLE $schema.hatch_envs (
        env_id TEXT PRIMARY KEY,
        image_identifier TEXT NOT NULL,
        image_version TEXT,
        generation TEXT NOT NULL,
        zombie_at BIGINT NOT NULL,
        microvm_id TEXT,
        endpoint_url TEXT,
        vm_created_at BIGINT,
        registered_at BIGINT NOT NULL,
        updated_at BIGINT NOT NULL
      );
      CREATE TABLE $schema.hatch_cleanups (
        seq BIGINT GENERATED ALWAYS AS IDENTITY,
        env_id TEXT NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('microvm', 'image')),
        resource_id TEXT NOT NULL,
        retry_at BIGINT NOT NULL,
        PRIMARY KEY (env_id, kind, resource_id)
      );
      INSERT INTO $schema.hatch_envs (env_id, image_identifier, image_version, generation, zombie_at, registered_at, updated_at)
        VALUES ('pr-1', 'img-1', '2', 'gen-1', ${T0 + 1000}, ${T0}, ${T0});
      INSERT INTO $schema.hatch_cleanups (env_id, kind, resource_id, retry_at)
        VALUES ('pr-gone', 'image', 'img-old', ${T0});
    `);

    const store = await PostgresStore.open(schema.url);
    t.after(() => store.close());

    assert.equal((await schema.query("SELECT version FROM $schema.hatch_schema_version")).rows[0].version, 3);
    const env = await store.getEnv("pr-1");
    assert.equal(env.imageIdentifier, "img-1");
    assert.equal(env.metadata, undefined);
    assert.equal(env.configVars, undefined);
    assert.deepEqual((await store.listCleanups("pr-gone")).map((c) => c.resourceId), ["img-old"]);

    await store.enqueueCleanup("pr-gone", "webhook", '{"event":"env.destroyed"}', T0);
    await store.patchConfigVars("pr-1", { LOG_LEVEL: "debug" }, "gen-2", T0 + 10, T0 + 20);
    assert.deepEqual((await store.getEnv("pr-1")).configVars, { LOG_LEVEL: "debug" });
  });
}
