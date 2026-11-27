import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { PostgresStore } from "../../src/store-postgres.ts";
import { SqliteStore } from "../../src/store-sqlite.ts";

/** A PostgreSQL server the tests may create schemas in, e.g. postgres://postgres:postgres@127.0.0.1:5432/postgres. */
export const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;

/**
 * An empty PostgreSQL schema of its own for one test, and the connection URL that selects it.
 * `drop()` removes the schema again.
 */
export async function createPostgresSchema() {
  const schema = `hatch_test_${randomUUID().replaceAll("-", "")}`;
  const admin = new pg.Client({ connectionString: TEST_DATABASE_URL });
  await admin.connect();
  await admin.query(`CREATE SCHEMA ${schema}`);
  const url = new URL(TEST_DATABASE_URL);
  url.searchParams.set("options", `-c search_path=${schema}`);
  return {
    url: url.toString(),
    query: (text, values) => admin.query(text.replaceAll("$schema", schema), values),
    async drop() {
      await admin.query(`DROP SCHEMA ${schema} CASCADE`);
      await admin.end();
    },
  };
}

/**
 * The store implementations to run the same tests against. Each `open()` resolves with an empty
 * database: `connect()` opens a store on it (again, to stand in for a restart), `dispose()` removes it.
 * PostgreSQL takes part when TEST_DATABASE_URL is set.
 */
export const STORES = [
  {
    name: "sqlite",
    async open() {
      const directory = await mkdtemp(join(tmpdir(), "hatch-store-"));
      return {
        connect: async () => new SqliteStore(join(directory, "hatch.db")),
        dispose: () => rm(directory, { recursive: true, force: true }),
      };
    },
  },
  ...(TEST_DATABASE_URL
    ? [
        {
          name: "postgres",
          async open() {
            const schema = await createPostgresSchema();
            return { connect: () => PostgresStore.open(schema.url), query: schema.query, dispose: () => schema.drop() };
          },
        },
      ]
    : []),
];
