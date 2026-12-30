import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { describe, expect, it } from "vitest";
import { HumanMessage, MessageCodec, type CommitBatch } from "@beavory/core";
import { initialBatch } from "@beavory/core/testing/storage-conformance";
import { createPostgresqlBackend } from "../src/backend.js";
import { createPostgresqlGraphStore } from "../src/graph-store.js";
import { PostgresqlVectorStore } from "../src/vector.js";
import { connectionString, interceptPool, testDatabase } from "./database-fixture.js";

const DDL = /\b(CREATE|ALTER|DROP)\b/;
const WRITERS = 4;
const COMMITS_PER_WRITER = 100;
const OPENS = 100;
const REPAIRS = 10;
/** Of four tables that one commit writes. */
const DROPPED_INDEXES = ["checkpoints_page", "commits_thread", "messages_history", "threads_page"];
/** Makes an open that waits for a lock fail instead of hang. */
const LOCK_TIMEOUT = "-c lock_timeout=3000";
const { newPool, newSchema } = testDatabase();
const embedding = {
  ref: { providerId: "fixture", modelId: "model" },
  embedDocuments: async (input: readonly unknown[]) => input.map(() => [1, 0]),
  embedQuery: async () => [1, 0],
};
const content = { text: "text", format: "text" as const, metadata: {} };
const vectors = (pool: Pool, schema: string, collection?: string) => new PostgresqlVectorStore({ pool, schema, embedding, collection });
const open = {
  state: (pool: Pool, schema: string): Promise<unknown> => createPostgresqlBackend({ pool, schema }),
  graph: (pool: Pool, schema: string): Promise<unknown> => createPostgresqlGraphStore({ pool, schema }),
  vector: (pool: Pool, schema: string): Promise<unknown> => vectors(pool, schema).info(),
};
type Kind = keyof typeof open;
const TABLE = { state: "sessions", graph: "graph_steps", vector: "vector_collections" };

/** `count` commits of one message each on a Thread of its own. */
async function write(pool: Pool, schema: string, threadId: string, count: number) {
  const backend = await createPostgresqlBackend({ pool, schema });
  const lease = await backend.ownership.acquire({ threadId, ownerToken: "owner", ttlMs: 60000 });
  let batch: CommitBatch = initialBatch(threadId);
  for (let index = 0; index < count; index++) {
    await backend.commits.commit(batch, lease);
    batch = {
      ...batch, commitId: `${threadId}-${index}`, expectedRevision: index + 1,
      checkpoint: { ...batch.checkpoint, id: `${threadId}-cp-${index}`, parentCheckpointId: batch.checkpoint.id, revision: index + 2 },
      messages: { keep: index, append: [MessageCodec.encode(new HumanMessage("text"))], openToolCalls: false },
    };
  }
}

/** `pool` that runs `before` once, in place of the first statement `matches` accepts; `before` decides when it is sent. */
function interrupted(pool: Pool, matches: RegExp, before: (send: () => Promise<unknown>) => Promise<unknown>, skipLocks = false): Pool {
  let done = false;
  return interceptPool(pool, async (send, sql) => {
    if (skipLocks && sql.includes("pg_advisory_xact_lock")) return { rows: [] };
    if (done || !matches.test(sql)) return send();
    done = true;
    return before(send);
  });
}

describe.skipIf(!connectionString)("opening PostgreSQL storage (requires BEAVORY_TEST_POSTGRES_URL)", () => {
  it.each(["state", "graph", "vector"] as const)("sends no DDL and takes no lock when %s storage opens on its own tables", async (kind) => {
    const pool = newPool(), schema = newSchema(), log: string[] = [];
    await open[kind](pool, schema);
    if (kind === "vector") await vectors(pool, schema).insert([content]);
    const logging = interceptPool(pool, (send, sql) => { log.push(sql); return send(); });
    await open[kind](logging, schema);
    expect(log.filter((sql) => /INSERT|pg_advisory/.test(sql))).toEqual([]);
    if (kind === "vector") await vectors(logging, schema).insert([content]);
    expect(log.length).toBeGreaterThan(0);
    expect(log.filter((sql) => DDL.test(sql))).toEqual([]);
  });

  it("creates only an index that is missing", async () => {
    const pool = newPool(), schema = newSchema(), log: string[] = [];
    await open.state(pool, schema);
    await pool.query(`DROP INDEX "${schema}".messages_history`);
    await open.state(interceptPool(pool, (send, sql) => { log.push(sql); return send(); }), schema);
    expect(log.filter((sql) => DDL.test(sql))).toEqual([expect.stringMatching(/^CREATE INDEX "messages_history"[^;]*$/)]);
  });

  it("opens again and again while others commit, with no error on either side", async () => {
    const pool = newPool(), opener = newPool(), schema = newSchema();
    for (const kind of ["state", "graph", "vector"] as const) await open[kind](pool, schema);
    const opening = async () => {
      for (let index = 0; index < OPENS; index++)
        for (const kind of ["state", "graph", "vector"] as const) await open[kind](opener, schema);
    };
    const results = await Promise.allSettled([
      opening(), ...Array.from({ length: WRITERS }, (_, index) => write(pool, schema, `t${index}`, COMMITS_PER_WRITER)),
    ]);
    expect(results.filter(({ status }) => status === "rejected")).toEqual([]);
  }, 60000);

  it("creates missing indexes of several tables while others commit, with no error on either side", async () => {
    const pool = newPool(), schema = newSchema(), openers = [newPool(), newPool()];
    await open.state(pool, schema);
    const repairing = async () => {
      for (let index = 0; index < REPAIRS; index++) {
        for (const name of DROPPED_INDEXES) await pool.query(`DROP INDEX "${schema}".${name}`);
        await Promise.all(openers.map((opener) => open.state(opener, schema)));
        const { rows } = await pool.query("SELECT 1 FROM pg_indexes WHERE schemaname=$1 AND indexname=ANY($2)", [schema, DROPPED_INDEXES]);
        expect(rows).toHaveLength(DROPPED_INDEXES.length);
      }
    };
    const results = await Promise.allSettled([
      repairing(), ...Array.from({ length: WRITERS }, (_, index) => write(pool, schema, `t${index}`, COMMITS_PER_WRITER)),
    ]);
    expect(results.filter(({ status }) => status === "rejected")).toEqual([]);
  }, 60000);

  it.each(["state", "graph", "vector"] as const)("opens complete %s storage in a read-only session", async (kind) => {
    const pool = newPool(), schema = newSchema(), readOnly = newPool({ options: "-c default_transaction_read_only=on" });
    await open[kind](pool, schema);
    await open[kind](readOnly, schema);
    await expect(open[kind](readOnly, newSchema())).rejects.toMatchObject({ code: "25006" });
  });

  it("opens while a long insert holds the lock of a collection", async () => {
    const pool = newPool(), schema = newSchema(), opener = newPool({ options: LOCK_TIMEOUT });
    for (const kind of ["state", "graph", "vector"] as const) await open[kind](pool, schema);
    const inserting = await pool.connect();
    try {
      await inserting.query("BEGIN");
      await inserting.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [`${schema}:vector:default`]);
      const results = await Promise.allSettled([
        vectors(opener, schema).info(), open.state(opener, schema), open.graph(opener, schema),
        // Creating another collection needs the lock of all openings, which nobody holds.
        vectors(opener, schema, "other").info(),
      ]);
      expect(results.filter(({ status }) => status === "rejected")).toEqual([]);
    } finally {
      await inserting.query("ROLLBACK");
      inserting.release();
    }
  });

  it("opens existing tables for a role that may use them but not create or own any", async ({ skip }) => {
    const pool = newPool(), schema = newSchema(), role = "beavory_test_role_" + randomUUID().replaceAll("-", "");
    const { rows: [user] } = await pool.query("SELECT rolsuper FROM pg_roles WHERE rolname=current_user");
    if (!user.rolsuper) skip("the test user may not create and take on a role");
    for (const kind of ["state", "graph", "vector"] as const) await open[kind](pool, schema);
    await vectors(pool, schema).insert([content]);
    await pool.query(`CREATE ROLE ${role}`);
    try {
      await pool.query(`GRANT USAGE ON SCHEMA "${schema}" TO ${role};
        GRANT SELECT,INSERT,UPDATE,DELETE ON ALL TABLES IN SCHEMA "${schema}" TO ${role};
        GRANT USAGE ON ALL SEQUENCES IN SCHEMA "${schema}" TO ${role}`);
      const limited = newPool({ options: `-c role=${role}` });
      expect((await limited.query("SELECT current_user AS name")).rows).toEqual([{ name: role }]);
      await expect(limited.query(`CREATE TABLE "${schema}".mine(id text)`)).rejects.toMatchObject({ code: "42501" });
      for (const kind of ["state", "graph", "vector"] as const) await open[kind](limited, schema);
      await write(limited, schema, "t1", 2);
      expect(await vectors(limited, schema).insert([content])).toHaveLength(1);
    } finally {
      await pool.query(`DROP OWNED BY ${role}; DROP ROLE ${role}`);
    }
  });

  describe.each<[Kind]>([["state"], ["graph"], ["vector"]])("%s storage whose names are checked while others create them", (kind) => {
    const refused = {
      name: kind === "vector" ? "BeavoryRagError" : "BeavoryError", code: "InvalidConfiguration",
      message: expect.stringMatching(new RegExp(`"${TABLE[kind]}".*schema option`)),
    };

    it("names the application's table committed between the check and the creation", async () => {
      const pool = newPool(), schema = newSchema();
      await pool.query(`CREATE SCHEMA "${schema}"`);
      const racing = interrupted(pool, DDL, async (send) => {
        await pool.query(`CREATE TABLE "${schema}".${TABLE[kind]}(id integer)`);
        return send();
      });
      await expect(open[kind](racing, schema)).rejects.toMatchObject(refused);
      const { rows } = await pool.query("SELECT tablename FROM pg_tables WHERE schemaname=$1", [schema]);
      expect(rows).toEqual([{ tablename: TABLE[kind] }]);
    });

    it("names the application's table committed while the creation waits for it", async () => {
      const pool = newPool(), schema = newSchema();
      await pool.query(`CREATE SCHEMA "${schema}"`);
      const racing = interrupted(pool, DDL, async (send) => {
        const migration = await pool.connect();
        try {
          await migration.query(`BEGIN; CREATE TABLE "${schema}".${TABLE[kind]}(id integer)`);
          const { rows: [{ pid }] } = await migration.query("SELECT pg_backend_pid() AS pid");
          const creating = send();
          creating.catch(() => { });
          await expect.poll(async () =>
            (await pool.query("SELECT 1 FROM pg_stat_activity WHERE $1::integer=ANY(pg_blocking_pids(pid))", [pid])).rowCount, { timeout: 5000 }).toBe(1);
          await migration.query("COMMIT");
          return await creating;
        } finally {
          // Ends the transaction if the test failed before COMMIT: what waits for it would hang.
          await migration.query("ROLLBACK");
          migration.release();
        }
      });
      await expect(open[kind](racing, schema)).rejects.toMatchObject(refused);
    });

    it("opens when others created the schema or all of its tables meanwhile", async () => {
      const pool = newPool(), schema = newSchema(), other = newSchema();
      await open[kind](interrupted(pool, DDL, async (send) => {
        await pool.query(`CREATE SCHEMA "${schema}"`);
        return send();
      }), schema);
      const lockless = interceptPool(pool, (send, sql) => sql.includes("pg_advisory_xact_lock") ? Promise.resolve({ rows: [] }) : send());
      await open[kind](interrupted(pool, DDL, async (send) => {
        await open[kind](lockless, other);
        return send();
      }, true), other);
      await open[kind](pool, schema);
      await open[kind](pool, other);
    });
  });

  it("names what took the name of the vector index during the first insert", async () => {
    const pool = newPool(), schema = newSchema();
    let taken = "";
    const store = vectors(interrupted(pool, /USING hnsw/, async (send) => {
      taken = (await pool.query("SELECT tablename FROM pg_tables WHERE schemaname=$1 AND tablename LIKE 'v\\_%'", [schema])).rows[0].tablename + "_cos";
      await pool.query(`CREATE SEQUENCE "${schema}".${taken}`);
      return send();
    }), schema);
    const error = await store.insert([content]).then(() => null, (error) => error);
    expect(error).toMatchObject({ name: "BeavoryRagError", code: "InvalidConfiguration", message: expect.stringContaining(`"${taken}"`) });
    expect((await store.list()).items).toEqual([]);
  });
});
