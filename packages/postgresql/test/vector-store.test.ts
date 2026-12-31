import { expect, it, vi } from "vitest";
import type { Pool, PoolClient } from "pg";
import { z } from "zod";
import { BeavoryRagError, type VectorFilter } from "@beavory/rag";
import { PostgresqlVectorStore } from "../src/vector.js";

const content = { text: "hello", format: "text" as const, metadata: { project: "handbook" } };

function fixture() {
  const ref = { providerId: "fixture", modelId: "test" };
  const embedding = { ref, embedDocuments: vi.fn(async (input: readonly unknown[]) => input.map(() => [1, 0])), embedQuery: vi.fn(async () => [1, 0]) };
  const model = { ...ref };
  let dimensions: number | null = null;
  let rows = false;
  const query = vi.fn(async (sql: string, values?: unknown[]): Promise<{ rows: Record<string, unknown>[]; rowCount: number }> => {
    if (sql.includes("FROM pg_extension")) return { rows: [{ schema: "extensions" }], rowCount: 1 };
    if (sql.includes("SELECT model,dimensions")) return { rows: [{ model, dimensions }], rowCount: 1 };
    if (sql.includes("SELECT dimensions")) return { rows: [{ dimensions }], rowCount: 1 };
    if (sql.startsWith("UPDATE") && sql.includes("SET dimensions")) dimensions = values![0] as number;
    if (sql.includes("jsonb_to_recordset")) { rows = true; return { rows: [], rowCount: JSON.parse(values![0] as string).length }; }
    if (sql.includes("SELECT 1 AS present")) return { rows: rows ? [{ present: 1 }] : [], rowCount: rows ? 1 : 0 };
    return { rows: [], rowCount: 0 };
  });
  const release = vi.fn();
  const connect = vi.fn(async () => ({ query, release }) as unknown as PoolClient);
  const end = vi.fn();
  const pool = { connect, end } as unknown as Pool;
  return { pool, query, release, connect, end, embedding, setDimensions(value: number) { dimensions = value; } };
}

it("initializes lazily and reports null dimensions without calling the model", async () => {
  const f = fixture();
  const store = new PostgresqlVectorStore({ pool: f.pool, embedding: f.embedding });
  expect(f.connect).not.toHaveBeenCalled();
  expect(await store.info()).toEqual({ collection: "default", model: f.embedding.ref, dimensions: null });
  expect(f.embedding.embedDocuments).not.toHaveBeenCalled();
  expect(f.embedding.embedQuery).not.toHaveBeenCalled();
  expect(f.query.mock.calls.some(([sql]) => sql.includes("CREATE EXTENSION"))).toBe(false);
  expect(f.release).toHaveBeenCalledTimes(f.connect.mock.calls.length);
});

it("embeds outside transactions and sends one ordered atomic bulk insert", async () => {
  const f = fixture();
  let active = false;
  const query = f.query.getMockImplementation()!;
  f.query.mockImplementation(async (sql, values) => {
    if (sql.startsWith("BEGIN")) active = true;
    if (sql === "COMMIT" || sql === "ROLLBACK") active = false;
    return query(sql, values);
  });
  f.embedding.embedDocuments.mockImplementation(async input => { expect(active).toBe(false); return input.map(() => [1, 0]); });
  const store = new PostgresqlVectorStore({ pool: f.pool, embedding: f.embedding, collection: "handbook" });
  const original = structuredClone(content);
  const pending = store.insert([original, { ...content, text: "second" }]);
  original.text = "changed";
  const ids = await pending;
  expect(ids).toHaveLength(2);
  expect(ids.every(id => /^[a-f0-9-]{36}$/.test(id))).toBe(true);
  expect(f.embedding.embedDocuments).toHaveBeenCalledWith([content, { ...content, text: "second" }]);
  const inserts = f.query.mock.calls.filter(([sql]) => sql.includes("jsonb_to_recordset"));
  expect(inserts).toHaveLength(1);
  expect(JSON.parse(inserts[0]![1]![0] as string).map((row: { id: string }) => row.id)).toEqual(ids);
  expect((await store.info()).dimensions).toBe(2);
});

it("propagates provider failure without publishing records or leaking clients", async () => {
  const f = fixture(), error = Error("provider failed");
  f.embedding.embedDocuments.mockRejectedValueOnce(error);
  const store = new PostgresqlVectorStore({ pool: f.pool, embedding: f.embedding });
  await expect(store.insert([content])).rejects.toBe(error);
  expect(f.query.mock.calls.some(([sql]) => sql.includes("jsonb_to_recordset"))).toBe(false);
  expect(f.release).toHaveBeenCalledTimes(f.connect.mock.calls.length);
});

it("rejects changed model identity and incompatible dimensions", async () => {
  const f = fixture();
  const store = new PostgresqlVectorStore({ pool: f.pool, embedding: f.embedding });
  await store.info();
  f.embedding.ref.modelId = "changed";
  await expect(store.insert([content])).rejects.toMatchObject({ code: "InvalidConfiguration" });
  f.embedding.ref.modelId = "test";
  f.setDimensions(3);
  await expect(store.insert([content])).rejects.toMatchObject({ code: "InvalidData" });
});

it("closes only its facade and rejects further work", async () => {
  const f = fixture();
  const store = new PostgresqlVectorStore({ pool: f.pool, embedding: f.embedding });
  await store.close(); await store.close();
  await expect(store.info()).rejects.toMatchObject({ code: "Disposed" });
  await expect(store.insert([content])).rejects.toMatchObject({ code: "Disposed" });
  expect(f.end).not.toHaveBeenCalled();
  expect(f.connect).not.toHaveBeenCalled();
});

it("validates inputs without contacting the pool", async () => {
  const f = fixture(), store = new PostgresqlVectorStore({ pool: f.pool, embedding: f.embedding });
  expect(() => new PostgresqlVectorStore({ pool: f.pool, embedding: f.embedding, schema: null as never }))
    .toThrow(expect.objectContaining({ code: "InvalidConfiguration" }));
  await expect(store.insert([{ ...content, text: 1 } as never])).rejects.toMatchObject({ code: "InvalidData" });
  await expect(store.list({ filter: {} })).rejects.toMatchObject({ code: "InvalidConfiguration" });
  await expect(store.delete({ ids: [] })).rejects.toMatchObject({ code: "InvalidConfiguration" });
  await expect(store.search("q", { topK: 0 })).rejects.toMatchObject({ code: "InvalidConfiguration" });
  for (const options of [null, { limit: 0 }, { limit: 201 }, { limit: "1" }, { cursor: 1 }, { offset: 1 }, { filter: { metadata: { x: undefined } } }])
    await expect(store.list(options as never)).rejects.toMatchObject({ code: "InvalidConfiguration" });
  const foreign = Buffer.from(JSON.stringify(["other", 1])).toString("base64url");
  for (const cursor of ["", "garbage", "2", foreign, Buffer.from(JSON.stringify(["default", 0])).toString("base64url")])
    await expect(store.list({ cursor })).rejects.toMatchObject({ code: "InvalidData" });
  expect(f.connect).not.toHaveBeenCalled();
});

it("keeps native search and storage usable when pg_search is absent", async () => {
  const f = fixture();
  const query = f.query.getMockImplementation()!;
  f.query.mockImplementation(async (sql, values) => {
    if (sql.includes("FROM pg_extension") && (sql.includes("pg_search") || values?.includes("pg_search")))
      return { rows: [], rowCount: 0 };
    return query(sql, values);
  });
  const store = new PostgresqlVectorStore({ pool: f.pool, embedding: f.embedding });
  await expect(store.searchBM25("manual")).rejects.toMatchObject({ code: "InvalidConfiguration" });
  expect(await store.searchNative("manual")).toEqual([]);
  expect((await store.list()).items).toEqual([]);
  expect(await store.info()).toMatchObject({ dimensions: null });
  expect(f.embedding.embedDocuments).not.toHaveBeenCalled();
  expect(f.embedding.embedQuery).not.toHaveBeenCalled();
  expect(f.query.mock.calls.some(([sql]) => /CREATE EXTENSION|ALTER SYSTEM|SET shared_preload/i.test(sql))).toBe(false);
  expect(f.release).toHaveBeenCalledTimes(f.connect.mock.calls.length);
});

it("validates both lexical APIs before pool access", async () => {
  const f = fixture(), store = new PostgresqlVectorStore({ pool: f.pool, embedding: f.embedding });
  for (const method of [store.searchBM25.bind(store), store.searchNative.bind(store)]) {
    await expect(method(" ")).rejects.toMatchObject({ code: "InvalidData" });
    await expect(method("q", { topK: 0 })).rejects.toMatchObject({ code: "InvalidConfiguration" });
    await expect(method("q", { filter: {} })).rejects.toMatchObject({ code: "InvalidConfiguration" });
    await expect(method("q", { scoreThreshold: 0.5 } as never)).rejects.toMatchObject({ code: "InvalidConfiguration" });
  }
  expect(f.connect).not.toHaveBeenCalled();
});

it("returns BM25 matches without embedding and initializes its native index once", async () => {
  const f = fixture();
  const query = f.query.getMockImplementation()!;
  const match = { id: "saved", created_at: "2026-11-03T00:00:00.000Z", content, score: 2.5 };
  f.query.mockImplementation(async (sql, values) => {
    if (sql.includes("FROM pg_operator")) return { rows: [{ schema: "public" }], rowCount: 1 };
    if (sql.includes("pdb.score(")) return { rows: [match], rowCount: 1 };
    return query(sql, values);
  });
  const store = new PostgresqlVectorStore({ pool: f.pool, embedding: f.embedding });
  const expected = [{ id: match.id, createdAt: match.created_at, content, score: match.score }];
  expect(await store.searchBM25("hello")).toEqual(expected);
  expect(await store.searchBM25("hello", { topK: 1, filter: { metadata: { project: "handbook" } } })).toEqual(expected);
  expect(f.query.mock.calls.filter(([sql]) => sql.includes("USING bm25"))).toHaveLength(1);
  expect(f.embedding.embedQuery).not.toHaveBeenCalled();
  expect(f.embedding.embedDocuments).not.toHaveBeenCalled();
  expect(f.release).toHaveBeenCalledTimes(f.connect.mock.calls.length);
});

it("creates no BM25 index when the collection has one", async () => {
  const f = fixture(), query = f.query.getMockImplementation()!;
  f.query.mockImplementation(async (sql, values) => {
    if (sql.includes("FROM pg_operator")) return { rows: [{ schema: "public" }], rowCount: 1 };
    // The name check finds the collection's table with all of its indexes.
    if (sql.includes("pg_class") && (values![1] as string[]).length === 4) {
      const [table, ...indexes] = values![1] as string[];
      const columns = ["sequence int8", "id text", "created_at text", "content jsonb", "vector jsonb", "embedding vector", "search_text text"];
      return { rows: [{ name: table, kind: "r", indexed: null, columns }, ...indexes.map(name => ({ name, kind: "i", indexed: table, columns: null }))], rowCount: 4 };
    }
    return query(sql, values);
  });
  await new PostgresqlVectorStore({ pool: f.pool, embedding: f.embedding }).searchBM25("hello");
  expect(f.query.mock.calls.filter(([sql]) => sql.includes("USING bm25"))).toEqual([]);
});

it.each(["XX000", "23505"])("preserves native %s write errors and releases the transaction client", async code => {
  const f = fixture(), failure = Object.assign(Error("write failed"), { code });
  const query = f.query.getMockImplementation()!;
  f.query.mockImplementation(async (sql, values) => {
    if (sql.includes("jsonb_to_recordset")) throw failure;
    return query(sql, values);
  });
  const store = new PostgresqlVectorStore({ pool: f.pool, embedding: f.embedding });
  await expect(store.insert([content])).rejects.toBe(failure);
  expect(f.query.mock.calls.some(([sql]) => sql === "ROLLBACK")).toBe(true);
  expect(f.release).toHaveBeenCalledTimes(f.connect.mock.calls.length);
  expect(f.end).not.toHaveBeenCalled();
});

it("parses metadata with metadataSchema before contacting the pool and inserts the output", async () => {
  const f = fixture();
  const store = new PostgresqlVectorStore({
    pool: f.pool, embedding: f.embedding,
    metadataSchema: z.object({ team: z.string().transform(team => team.toUpperCase()), year: z.number().int() }),
  });
  const error = await store.insert([
    { ...content, metadata: { team: "core", year: 2026 } },
    { ...content, metadata: { team: 1, year: "x" } as never },
  ]).catch((error: unknown) => error);
  expect(BeavoryRagError.isInstance(error)).toBe(true);
  expect(error).toMatchObject({ code: "InvalidData", details: { target: "metadata", index: 1, issues: ["team: expected string", "year: expected number"] } });
  expect(f.connect).not.toHaveBeenCalled();
  expect(f.embedding.embedDocuments).not.toHaveBeenCalled();
  await store.insert([{ ...content, metadata: { team: "core", year: 2026 } }]);
  const [insert] = f.query.mock.calls.filter(([sql]) => sql.includes("jsonb_to_recordset"));
  expect(JSON.parse(insert![1]![0] as string)[0].content.metadata).toEqual({ team: "CORE", year: 2026 });
  expect(() => new PostgresqlVectorStore({ pool: f.pool, embedding: f.embedding, metadataSchema: {} as never }))
    .toThrow(expect.objectContaining({ code: "InvalidConfiguration" }));
});

it("lists by keyset after the cursor's sequence and fetches one extra row for nextCursor", async () => {
  const f = fixture();
  const row = (sequence: string) => ({ sequence, id: "id" + sequence, created_at: "2026-01-01T00:00:00.000Z", content, vector: [1, 0] });
  const query = f.query.getMockImplementation()!;
  f.query.mockImplementation(async (sql, values) => sql.includes("sequence>$")
    ? { rows: [row("4"), row("7"), row("9")].filter(r => Number(r.sequence) > Number(values![values!.length - 2])).slice(0, values!.at(-1) as number), rowCount: 0 }
    : query(sql, values));
  const store = new PostgresqlVectorStore({ pool: f.pool, embedding: f.embedding });
  const first = await store.list({ limit: 2, filter: { metadata: { project: "handbook" } } });
  expect(first.items.map(record => record.id)).toEqual(["id4", "id7"]);
  expect(first.items[0]).not.toHaveProperty("sequence");
  const [sql, values] = f.query.mock.calls.find(([sql]) => sql.includes("sequence>$"))!;
  expect(sql).toMatch(/AND sequence>\$3 ORDER BY sequence LIMIT \$4/);
  expect(values).toEqual(["project", JSON.stringify("handbook"), 0, 3]);
  const last = await store.list({ limit: 2, cursor: first.nextCursor! });
  expect(last).toEqual({ items: [expect.objectContaining({ id: "id9" })], nextCursor: null });
  expect((await store.list()).nextCursor).toBeNull();
  expect(f.query.mock.calls.filter(([sql]) => sql.includes("sequence>$")).at(-1)![1]).toEqual([0, 51]);
});

it("parses async metadataSchema refinements and transforms, and names target and index for non-object output", async () => {
  const f = fixture();
  const store = new PostgresqlVectorStore({
    pool: f.pool, embedding: f.embedding,
    metadataSchema: z.object({ team: z.string().refine(async team => team !== "blocked").transform(async team => team.toUpperCase()) }),
  });
  await expect(store.insert([{ ...content, metadata: { team: "core" } }, { ...content, metadata: { team: "blocked" } }]))
    .rejects.toMatchObject({ code: "InvalidData", details: { target: "metadata", issues: ["team: custom"], index: 1 } });
  expect(f.connect).not.toHaveBeenCalled();
  await store.insert([{ ...content, metadata: { team: "core" } }]);
  const [insert] = f.query.mock.calls.filter(([sql]) => sql.includes("jsonb_to_recordset"));
  expect(JSON.parse(insert![1]![0] as string)[0].content.metadata).toEqual({ team: "CORE" });
  const arrays = new PostgresqlVectorStore({ pool: f.pool, embedding: f.embedding, metadataSchema: z.any().transform(() => [1]) as never });
  const error = await arrays.insert([content]).catch((error: unknown) => error);
  expect(BeavoryRagError.isInstance(error)).toBe(true);
  expect(error).toMatchObject({
    code: "InvalidData", message: "metadata does not match its schema: result: expected object",
    details: { target: "metadata", issues: ["result: expected object"], index: 0 }
  });
});

const UNSTORABLE = ["value: expected text without U+0000 or lone surrogates"];
const wrote = (f: ReturnType<typeof fixture>) => f.query.mock.calls.some(([sql]) => sql.includes("jsonb_to_recordset"));

it("rejects a batch whose last content holds U+0000 or an oversized filter value before embedding", async () => {
  const f = fixture();
  const store = new PostgresqlVectorStore({ pool: f.pool, embedding: f.embedding });
  await expect(store.insert([content, { ...content, metadata: { note: "a\u0000b" } }])).rejects.toMatchObject({
    code: "InvalidData", details: { target: "metadata", issues: UNSTORABLE, index: 1 },
  });
  await expect(store.insert([content, { ...content, metadata: { note: "x".repeat(40000) } }])).rejects.toMatchObject({
    code: "InvalidData", details: { target: "metadata", index: 1 },
  });
  expect(f.embedding.embedDocuments).not.toHaveBeenCalled();
  expect(wrote(f)).toBe(false);
});

it("rejects lone surrogates in text, metadata keys and source, and in queries", async () => {
  const f = fixture();
  const store = new PostgresqlVectorStore({ pool: f.pool, embedding: f.embedding });
  for (const bad of [{ ...content, text: "a\uD800b" }, { ...content, metadata: { ["k\uDC00"]: 1 } }, { ...content, source: { uri: "doc\uD800" } }])
    await expect(store.insert([bad])).rejects.toMatchObject({ code: "InvalidData", details: { issues: UNSTORABLE, index: 0 } });
  for (const query of ["a\u0000", "a\uD800"])
    for (const search of [store.search, store.searchBM25, store.searchNative])
      await expect(search.call(store, query)).rejects.toMatchObject({ code: "InvalidData", details: { target: "input", issues: UNSTORABLE } });
  expect(f.embedding.embedDocuments).not.toHaveBeenCalled();
  expect(f.embedding.embedQuery).not.toHaveBeenCalled();
});

it("limits topK to 1000 and vectors to 2000 dimensions", async () => {
  const f = fixture();
  const store = new PostgresqlVectorStore({ pool: f.pool, embedding: f.embedding });
  for (const search of [store.search, store.searchBM25, store.searchNative])
    await expect(search.call(store, "q", { topK: 1001 })).rejects.toMatchObject({ code: "InvalidConfiguration" });
  f.embedding.embedDocuments.mockImplementationOnce(async input => input.map(() => Array.from({ length: 2001 }, () => 1)));
  await expect(store.insert([content])).rejects.toMatchObject({ code: "InvalidData" });
  expect(wrote(f)).toBe(false);
});

it("rejects every call with Disposed after close", async () => {
  const f = fixture();
  const store = new PostgresqlVectorStore({ pool: f.pool, embedding: f.embedding });
  await store.close(); await store.close();
  for (const call of [
    () => store.insert([content]), () => store.info(), () => store.get("id"), () => store.list(), () => store.search("a"),
    () => store.searchBM25("a"), () => store.searchNative("a"), () => store.delete({ ids: ["id"] }),
  ])
    await expect(call()).rejects.toSatisfy(error => BeavoryRagError.isInstance(error) && error.code === "Disposed");
});

it("raises hnsw.ef_search to topK inside the unfiltered search transaction only", async () => {
  const f = fixture();
  const store = new PostgresqlVectorStore({ pool: f.pool, embedding: f.embedding });
  await store.insert([content]);
  const sent = async (options: object) => {
    f.query.mockClear();
    await store.search("q", options);
    return f.query.mock.calls.map(([sql, values]) => ({ sql, values }));
  };
  for (const [options, ef] of [[{ topK: 50 }, "50"], [{}, "40"], [{ topK: 1000 }, "1000"]] as const) {
    const calls = await sent(options);
    const set = calls.findIndex(call => call.sql.includes("set_config('hnsw.ef_search'"));
    expect(calls[set]!.values).toEqual([ef]);
    expect(calls[set]!.sql).toContain(", true)");
    // Never lowers a higher value the server or session already uses.
    expect(calls[set]!.sql).toContain("GREATEST($1::int, NULLIF(current_setting('hnsw.ef_search', true), '')::int)");
    // Same transaction as the search: a BEGIN before it, then the search, then COMMIT, with no other boundary.
    const control = (call: { sql: string }) => /^(BEGIN|COMMIT|ROLLBACK)/.test(call.sql);
    expect(calls.slice(0, set).findLast(control)?.sql).toMatch(/^BEGIN/);
    const after = calls.slice(set + 1);
    expect(after.findIndex(call => call.sql.includes("<=>"))).toBeLessThan(after.findIndex(control));
    expect(after.find(control)?.sql).toBe("COMMIT");
  }
  const filtered = await sent({ topK: 50, filter: { metadata: { project: "handbook" } } });
  expect(filtered.some(call => call.sql.includes("hnsw.ef_search"))).toBe(false);
});

it("rejects filters with unstorable text or an oversized token as InvalidConfiguration before any query", async () => {
  const f = fixture();
  const store = new PostgresqlVectorStore({ pool: f.pool, embedding: f.embedding });
  for (const filter of [
    { metadata: { note: "a\u0000b" } }, { metadata: { ["k\uD800"]: 1 } }, { source: { uri: "doc\uDC00" } },
    { metadata: { note: "x".repeat(40000) } }, { source: { uri: "u".repeat(40000) } },
  ] as VectorFilter[])
    for (const call of [() => store.list({ filter }), () => store.search("a", { filter }), () => store.searchBM25("a", { filter }),
    () => store.searchNative("a", { filter }), () => store.delete({ filter })])
      await expect(call()).rejects.toMatchObject({ code: "InvalidConfiguration" });
  expect(f.connect).not.toHaveBeenCalled();
});

it("rejects an oversized source value and unstorable metadataSchema output before embedding", async () => {
  const f = fixture();
  const store = new PostgresqlVectorStore({ pool: f.pool, embedding: f.embedding });
  await expect(store.insert([{ ...content, source: { uri: "u".repeat(40000) } }])).rejects.toMatchObject({
    code: "InvalidData", details: { target: "input", index: 0 },
  });
  const parsed = new PostgresqlVectorStore({
    pool: f.pool, embedding: f.embedding, metadataSchema: z.object({ project: z.string().transform(project => project + "\u0000") }),
  });
  await expect(parsed.insert([content])).rejects.toMatchObject({
    code: "InvalidData", details: { target: "metadata", issues: UNSTORABLE, index: 0 },
  });
  expect(f.embedding.embedDocuments).not.toHaveBeenCalled();
  expect(wrote(f)).toBe(false);
});
