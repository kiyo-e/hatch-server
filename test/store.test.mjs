import test from "node:test";
import assert from "node:assert/strict";
import { STORES, TEST_DATABASE_URL } from "./helpers/stores.mjs";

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
