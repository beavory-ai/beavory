import { openDatabase } from "../src/database.js";
import { expect, it } from "vitest";
import DatabaseSync from "libsql";
import { initializeSchema } from "../src/schema.js";

it("initializes the current schema as v1 with tessar_ tables and indexes", async () => {
  const db = new DatabaseSync(":memory:");
  try {
    await initializeSchema(openDatabase({ database: db }));
    expect((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version).toBe(0);
    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")
      .all() as { name: string }[];
    expect(tables.map(row => row.name)).toEqual([
      "tessar_checkpoints",
      "tessar_commits",
      "tessar_interrupts",
      "tessar_leases",
      "tessar_messages",
      "tessar_model_attempts",
      "tessar_owned_states",
      "tessar_records",
      "tessar_schema",
      "tessar_sessions",
      "tessar_staging",
      "tessar_streams",
      "tessar_threads",
      "tessar_tool_executions",
      "tessar_turns",
    ]);
    const indexes = db
      .prepare("SELECT name FROM sqlite_master WHERE type='index' AND sql IS NOT NULL")
      .all() as { name: string }[];
    expect(indexes.length).toBeGreaterThan(0);
    for (const index of indexes) expect(index.name).toMatch(/^tessar_/);

    db.prepare("INSERT INTO tessar_owned_states VALUES(?,?,?)").run("saved", 1, "{}");
    await initializeSchema(openDatabase({ database: db }));
    expect((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version).toBe(0);
    expect((db.prepare("SELECT body FROM tessar_owned_states WHERE owner_key=?").get("saved") as { body: string }).body).toBe("{}");
  } finally {
    db.close();
  }
});

// These statements mirror the backend's purge, publish and ID lookup queries.
it("indexes record lookups by ID and the JSON paths purge and publish filter on", async () => {
  const db = new DatabaseSync(":memory:");
  try {
    await initializeSchema(openDatabase({ database: db }));
    const plan = (sql: string) =>
      (db.prepare("EXPLAIN QUERY PLAN " + sql).all() as { detail: string }[]).map(row => row.detail).join("\n");
    expect(plan("SELECT r.body FROM tessar_streams r CROSS JOIN tessar_threads t ON r.thread_id=t.id WHERE r.id='s' AND r.to_revision IS NULL AND t.deleted=0"))
      .toMatch(/USING INDEX tessar_streams_id/);
    expect(plan("SELECT 1 FROM tessar_threads WHERE json_extract(body,'$.parentThreadId')='t' OR json_extract(body,'$.sourceCheckpointId') IN (SELECT +id FROM tessar_checkpoints WHERE thread_id='t') LIMIT 1"))
      .toMatch(/USING INDEX tessar_threads_parent[\s\S]*USING INDEX tessar_threads_source/);
    expect(plan("DELETE FROM tessar_staging WHERE json_extract(body,'$.threadId')='t'"))
      .toMatch(/USING INDEX tessar_staging_thread/);
  } finally {
    db.close();
  }
});
