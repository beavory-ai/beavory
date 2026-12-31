import { openDatabase } from "../src/database.js";
import { expect, it } from "vitest";
import DatabaseSync from "libsql";
import { initializeSchema } from "../src/schema.js";

it("initializes the current schema as v1", async () => {
  const db = new DatabaseSync(":memory:");
  try {
    await initializeSchema(openDatabase({ database: db }));
    expect((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version).toBe(0);
    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")
      .all() as { name: string }[];
    expect(tables.map(row => row.name)).toEqual([
      "checkpoints",
      "commits",
      "interrupts",
      "leases",
      "messages",
      "model_attempts",
      "owned_states",
      "records",
      "schema",
      "sessions",
      "streams",
      "threads",
      "tool_executions",
      "turns",
    ]);

    db.prepare("INSERT INTO owned_states VALUES(?,?,?)").run("saved", 1, "{}");
    await initializeSchema(openDatabase({ database: db }));
    expect((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version).toBe(0);
    expect((db.prepare("SELECT body FROM owned_states WHERE owner_key=?").get("saved") as { body: string }).body).toBe("{}");
  } finally {
    db.close();
  }
});

// These statements mirror the backend's purge, commit and ID lookup queries.
it("indexes record lookups by ID and what purge and commit filter on", async () => {
  const db = new DatabaseSync(":memory:");
  try {
    await initializeSchema(openDatabase({ database: db }));
    const plan = (sql: string) =>
      (db.prepare("EXPLAIN QUERY PLAN " + sql).all() as { detail: string }[]).map(row => row.detail).join("\n");
    expect(plan("SELECT r.body FROM streams r CROSS JOIN threads t ON r.thread_id=t.id WHERE r.id='s' AND r.to_revision IS NULL AND t.deleted=0"))
      .toMatch(/USING INDEX streams_id/);
    expect(plan("SELECT 1 FROM threads WHERE json_extract(body,'$.parentThreadId')='t' OR json_extract(body,'$.sourceCheckpointId') IN (SELECT +id FROM checkpoints WHERE thread_id='t') LIMIT 1"))
      .toMatch(/USING INDEX threads_parent[\s\S]*USING INDEX threads_source/);
    expect(plan("SELECT body FROM streams WHERE thread_id='t' AND id='s' AND to_revision IS NULL"))
      .toMatch(/USING INDEX streams_current \(thread_id=\? AND id=\?\)/);
    expect(plan("UPDATE messages SET to_revision=2 WHERE thread_id='t' AND position>=1 AND to_revision IS NULL"))
      .toMatch(/USING INDEX messages_position \(thread_id=\? AND position>\?\)/);
  } finally {
    db.close();
  }
});
