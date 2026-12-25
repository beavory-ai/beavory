import { createHash, randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { JsonObject } from "@beavory/core";
import { z } from "zod";
import { BeavoryRagError, type Content, type EmbeddingModel } from "@beavory/rag";
import { MockEmbedding } from "@beavory/rag/testing";
import { PostgresqlVectorStore } from "../src/vector.js";

const connectionString = process.env.BEAVORY_TEST_POSTGRES_URL;
let hasBM25 = false;
const resources: { schema: string; pool: Pool; stores: PostgresqlVectorStore[] }[] = [];
const content = (text: string, metadata: Content["metadata"] = {}): Content => ({
  text, format: "text", metadata,
});
function model(vectors: number[][] = [[1, 0]], modelId = "test"): EmbeddingModel {
  return {
    ref: { providerId: "test", modelId },
    embedDocuments: vi.fn(async (input: readonly (string | { text: string })[]) => input.map((_, index) => vectors[index % vectors.length]!)),
    embedQuery: vi.fn(async () => [1, 0]),
  };
}
function fixture(embedding = model()) {
  const schema = "beavory_test_" + randomUUID().replaceAll("-", "");
  const pool = new Pool({ connectionString, connectionTimeoutMillis: 5000 });
  const stores: PostgresqlVectorStore[] = [];
  resources.push({ schema, pool, stores });
  const connect = (collection = "default", nextModel = embedding) => {
    const store = new PostgresqlVectorStore({ pool, schema, collection, embedding: nextModel });
    stores.push(store);
    return store;
  };
  const storeWith = <M extends JsonObject, I extends JsonObject>(metadataSchema: z.ZodType<M, I>) => {
    const store = new PostgresqlVectorStore({ pool, schema, embedding, metadataSchema });
    stores.push(store as never);
    return store;
  };
  return { schema, pool, connect, storeWith, store: connect() };
}
afterEach(async () => {
  for (const { schema, pool, stores } of resources.splice(0)) {
    try {
      await Promise.all(stores.map((store) => store.close()));
      if (!/^beavory_test_[a-f0-9]{32}$/.test(schema)) throw Error("Unsafe test schema cleanup");
      await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    } finally {
      await pool.end();
    }
  }
});

describe.skipIf(!connectionString)("PostgreSQL vector (requires BEAVORY_TEST_POSTGRES_URL)", () => {
  beforeAll(async () => {
    const pool = new Pool({ connectionString, connectionTimeoutMillis: 5000 });
    try {
      const result = await pool.query("SELECT 1 FROM pg_extension WHERE extname = 'vector'");
      if (!result.rowCount) throw Error("BEAVORY_TEST_POSTGRES_URL requires pgvector: enable CREATE EXTENSION vector in the test database");
      hasBM25 = !!(await pool.query("SELECT 1 FROM pg_extension WHERE extname='pg_search'")).rowCount;
      if (process.env.BEAVORY_TEST_POSTGRES_BM25 === "1" && !hasBM25)
        throw Error("BM25 test database requires the pg_search extension to be enabled");
    } finally {
      await pool.end();
    }
  });

  it("persists ordered UUID records, original vectors and native HNSW across reopen", async () => {
    const vectors = [[0.123456789123, 1], [1, 0]];
    const embedding = model(vectors);
    const { store, connect, pool, schema } = fixture(embedding);
    expect(await store.info()).toEqual({ collection: "default", model: embedding.ref, dimensions: null });
    const contents = [content("first"), content("second")];
    const ids = await store.insert(contents);
    expect(new Set(ids).size).toBe(2);
    for (const id of ids) expect(id).toMatch(/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/);
    const records = (await store.list()).items;
    expect(records.map((record) => record.id)).toEqual(ids);
    expect(records.map((record) => record.content)).toEqual(contents);
    expect(records.map((record) => record.vector)).toEqual(vectors);
    expect(new Date(records[0]!.createdAt).toISOString()).toBe(records[0]!.createdAt);
    expect(await store.get(ids[0]!)).toEqual(records[0]);
    expect(await store.get(randomUUID())).toBeNull();
    const table = "v_" + createHash("sha256").update("default").digest("hex").slice(0, 40);
    const indexes = await pool.query("SELECT indexdef FROM pg_indexes WHERE schemaname = $1 AND tablename = $2", [schema, table]);
    expect(indexes.rows.some((row) => /USING hnsw.*vector_cosine_ops/i.test(row.indexdef))).toBe(true);
    await store.close();
    const reopened = connect();
    expect((await reopened.list()).items).toEqual(records);
    expect((await reopened.info()).dimensions).toBe(2);
    expect(await reopened.delete({ ids })).toBe(2);
    expect((await reopened.info()).dimensions).toBe(2);
    expect(await pool.query("SELECT 1 AS alive")).toMatchObject({ rows: [{ alive: 1 }] });
    await expect(store.info()).rejects.toMatchObject({ code: "Disposed" });
  });

  it("returns topK results from unfiltered HNSW search and leaves ef_search at the server default", async () => {
    const schema = "beavory_test_" + randomUUID().replaceAll("-", "");
    // One connection, so a session-level change would still show on the next checkout. Without seqscan
    // the planner must use the HNSW index even for 60 rows, where ef_search caps the result count.
    const pool = new Pool({ connectionString, connectionTimeoutMillis: 5000, max: 1, options: "-c enable_seqscan=off" });
    const store = new PostgresqlVectorStore({ pool, schema, embedding: new MockEmbedding() });
    resources.push({ schema, pool, stores: [store] });
    await store.insert(Array.from({ length: 60 }, (_, index) => content(`record ${index} about topic ${index % 7}`)));
    expect(await store.search("record about topic", { topK: 50 })).toHaveLength(50);
    expect(await store.search("record about topic", { topK: 60 })).toHaveLength(60);
    const client = await pool.connect();
    try {
      expect((await client.query("SHOW hnsw.ef_search")).rows[0]["hnsw.ef_search"]).toBe("40");
    } finally {
      client.release();
    }
  });

  it("matches typed JSON scalar filters, source fields and pagination for list/delete", async () => {
    const { store } = fixture();
    const first = { ...content("number", { value: 1, enabled: true, nullable: null }), source: { uri: "urn:test", page: 1 } };
    const ids = await store.insert([first, content("string", { value: "1" }), content("missing")]);
    expect((await store.list({ filter: { source: first.source, metadata: { value: 1, enabled: true, nullable: null } } })).items.map((record) => record.id)).toEqual([ids[0]]);
    expect((await store.list({ filter: { metadata: { value: "1" } } })).items.map((record) => record.id)).toEqual([ids[1]]);
    expect((await store.list({ filter: { metadata: { nullable: null } } })).items.map((record) => record.id)).toEqual([ids[0]]);
    const firstPage = await store.list({ limit: 1 });
    expect(firstPage.nextCursor).toEqual(expect.any(String));
    expect(await store.list({ cursor: firstPage.nextCursor!, limit: 2 })).toEqual({ items: [expect.objectContaining({ id: ids[1] }), expect.objectContaining({ id: ids[2] })], nextCursor: null });
    expect(await store.delete({ ids: [ids[0]!, ids[0]!, randomUUID()] })).toBe(1);
    expect(await store.delete({ filter: { metadata: { value: "1" } } })).toBe(1);
    expect((await store.list()).items.map((record) => record.id)).toEqual([ids[2]]);
  });

  it("ranks cosine scores and applies filters before topK with one query embedding", async () => {
    const embedding = model([[1, 0], [0, 1], [-1, 0]]);
    const { store } = fixture(embedding);
    const ids = await store.insert([content("near"), content("side", { selected: true }), content("opposite", { selected: true })]);
    const results = await store.search("question");
    expect(results.map((result) => result.id)).toEqual(ids);
    expect(results.map((result) => result.score)).toEqual([1, 0, -1]);
    expect(embedding.embedQuery).toHaveBeenCalledExactlyOnceWith("question");
    expect((await store.search("question", { topK: 1, filter: { metadata: { selected: true } } })).map((result) => result.id)).toEqual([ids[1]]);
    expect((await store.search("question", { scoreThreshold: 0 })).map((result) => result.id)).toEqual(ids.slice(0, 2));
  });

  it("runs native full-text with literal OR terms, filters and no model calls", async () => {
    const embedding = model();
    const { store, connect } = fixture(embedding);
    const ids = await store.insert([content("alpha alpha alpha", { keep: false }), content("beta", { keep: true }), content("unrelated")]);
    const results = await store.searchNative("alpha beta");
    expect(new Set(results.map(row => row.id))).toEqual(new Set(ids.slice(0, 2)));
    expect(results.every(row => Number.isFinite(row.score) && row.score > 0 && !("vector" in row))).toBe(true);
    expect(results[0]!.score).toBeGreaterThanOrEqual(results[1]!.score);
    expect((await store.searchNative("alpha beta", { topK: 1, filter: { metadata: { keep: true } } })).map(row => row.id)).toEqual([ids[1]]);
    expect(await store.searchNative("* : \" ()")).toEqual([]);
    expect(await connect().searchNative("alpha beta")).toEqual(results);
    await store.delete({ ids: [ids[0]!] });
    expect(await store.searchNative("alpha")).toEqual([]);
    expect(embedding.embedQuery).not.toHaveBeenCalled();
    expect(embedding.embedDocuments).toHaveBeenCalledTimes(1);
  });

  it("uses native BM25 indexing when enabled and rejects only BM25 when absent", async () => {
    const embedding = model();
    const { store, connect } = fixture(embedding);
    const ids = await store.insert([content("alpha alpha", { keep: false }), content("alpha beta", { keep: true }), content("unrelated")]);
    if (!hasBM25) {
      await expect(store.searchText("alpha")).rejects.toMatchObject({ code: "InvalidConfiguration" });
      expect(await store.searchNative("alpha")).toHaveLength(2);
      expect((await store.list()).items).toHaveLength(3);
      return;
    }
    const results = await store.searchText("alpha");
    expect(new Set(results.map(row => row.id))).toEqual(new Set(ids.slice(0, 2)));
    expect(results.every(row => Number.isFinite(row.score) && !("vector" in row))).toBe(true);
    expect(results[0]!.score).toBeGreaterThanOrEqual(results[1]!.score);
    expect((await store.searchText("alpha", { topK: 1, filter: { metadata: { keep: true } } })).map(row => row.id)).toEqual([ids[1]]);
    const [later] = await store.insert([content("alpha later")]);
    expect((await connect().searchText("alpha later")).map(row => row.id)).toContain(later);
    await store.delete({ ids: [ids[0]!] });
    expect((await store.searchText("alpha")).map(row => row.id)).not.toContain(ids[0]);
    expect(embedding.embedQuery).not.toHaveBeenCalled();
  });

  it("isolates schemas and collections including hostile collection strings", async () => {
    const { store, connect } = fixture();
    const other = connect("x'; DROP SCHEMA public CASCADE; --");
    const isolated = fixture().store;
    const [id] = await store.insert([content("private")]);
    await other.insert([content("other")]);
    expect(await other.get(id!)).toBeNull();
    expect(await isolated.get(id!)).toBeNull();
    expect((await store.list()).items.map((record) => record.content.text)).toEqual(["private"]);
  });

  it("serializes first inserts across handles and rejects conflicting dimensions/model", async () => {
    const { store, connect } = fixture();
    const peer = connect();
    const inserted = await Promise.all([store.insert([content("first")]), peer.insert([content("second")])]);
    expect((await store.list()).items.map((record) => record.id).sort()).toEqual(inserted.flat().sort());
    const wrongDimensions = connect("default", model([[1, 0, 0]]));
    await expect(wrongDimensions.insert([content("bad")])).rejects.toMatchObject({ code: "InvalidData" });
    const wrongModel = connect("default", model([[1, 0]], "different"));
    await expect(wrongModel.info()).rejects.toMatchObject({ code: "InvalidConfiguration" });
    expect((await store.list()).items).toHaveLength(2);
  });

  it("leaves no writes on provider failure or invalid vector batches", async () => {
    const failure = Error("provider failed");
    const embedding = model();
    const { store } = fixture(embedding);
    vi.mocked(embedding.embedDocuments).mockRejectedValueOnce(failure);
    await expect(store.insert([content("failed")])).rejects.toBe(failure);
    vi.mocked(embedding.embedDocuments).mockResolvedValueOnce([[1, 0], [1, 0, 0]]);
    await expect(store.insert([content("one"), content("two")])).rejects.toMatchObject({ code: "InvalidData" });
    expect((await store.list()).items).toEqual([]);
    expect((await store.info()).dimensions).toBeNull();
    await store.insert([content("works")]);
    expect((await store.list()).items).toHaveLength(1);
  });

  it("allows only one dimension winner during conflicting first inserts", async () => {
    const { store, connect } = fixture();
    const peer = connect("default", model([[1, 0, 0]]));
    const results = await Promise.allSettled([
      store.insert([content("two dimensions")]),
      peer.insert([content("three dimensions")]),
    ]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(results.find((result) => result.status === "rejected")).toMatchObject({
      reason: { code: "InvalidData" },
    });
    const records = (await store.list()).items;
    expect(records).toHaveLength(1);
    expect((await store.info()).dimensions).toBe(records[0]!.vector.length);
  });

  it("rolls back native HNSW dimension errors and keeps the connection usable", async () => {
    const { store, pool } = fixture(model([Array.from({ length: 2001 }, () => 1)]));
    await expect(store.insert([content("too wide")])).rejects.toThrow(/2000|dimensions/i);
    expect((await store.info()).dimensions).toBeNull();
    expect((await store.list()).items).toEqual([]);
    expect(await pool.query("SELECT 1 AS alive")).toMatchObject({ rows: [{ alive: 1 }] });
  });

  it("parses metadata with metadataSchema before writing anything and stores the schema output", async () => {
    const store = fixture().storeWith(z.object({ team: z.string().transform(team => team.toUpperCase()), year: z.number().int() }));
    const error = await store.insert([
      content("good", { team: "core", year: 2026 }),
      content("bad", { team: 1, year: "x" }),
    ] as never).catch((error: unknown) => error);
    expect(BeavoryRagError.isInstance(error)).toBe(true);
    expect(error).toMatchObject({ code: "InvalidData", details: { target: "metadata", index: 1, issues: ["team: expected string", "year: expected number"] } });
    expect((await store.list()).items).toEqual([]);
    expect((await store.info()).dimensions).toBeNull();
    const [id] = await store.insert([{ text: "good", format: "text", metadata: { team: "core", year: 2026 } }]);
    const team: string = (await store.get(id!))!.content.metadata.team;
    expect(team).toBe("CORE");
    expect((await store.list({ filter: { metadata: { team: "CORE", year: 2026 } } })).items.map(row => row.id)).toEqual([id]);
  });

  it("pages every record exactly once by keyset with inserts and deletes between pages", async () => {
    const { store, connect } = fixture();
    const initial = await store.insert(Array.from({ length: 51 }, (_, i) => content("r" + i)));
    const first = await store.list();
    expect(first.items).toHaveLength(50);
    expect(first.nextCursor).toEqual(expect.any(String));
    expect((await store.list({ cursor: first.nextCursor! })).items.map(row => row.id)).toEqual([initial[50]]);
    expect((await store.list({ limit: 200 })).items).toHaveLength(51);
    const seen: string[] = [];
    let page = await store.list({ limit: 20 });
    seen.push(...page.items.map(row => row.id));
    await store.delete({ ids: [initial[0]!, initial[30]!] });
    const added = await store.insert([content("n0"), content("n1")]);
    while (page.nextCursor !== null) {
      page = await store.list({ limit: 20, cursor: page.nextCursor });
      seen.push(...page.items.map(row => row.id));
    }
    expect(new Set(seen).size).toBe(seen.length);
    expect(seen).toEqual([...initial.filter(id => id !== initial[30]), ...added]);
    const exact = await store.list({ limit: 51 });
    expect(exact.items).toHaveLength(51);
    expect(exact.nextCursor).toBeNull();
    const other = connect("other");
    await other.insert([content("a"), content("b")]);
    const foreign = (await other.list({ limit: 1 })).nextCursor!;
    for (const cursor of ["", "garbage", "1", foreign, first.nextCursor!.slice(1)])
      await expect(store.list({ cursor })).rejects.toMatchObject({ code: "InvalidData" });
    for (const limit of [0, 201])
      await expect(store.list({ limit })).rejects.toMatchObject({ code: "InvalidConfiguration" });
  });

  it("matches metadata filter keys and values with quote, dollar and dot characters literally", async () => {
    const { store } = fixture();
    const literal = { "a'b": "x'y", $where: "1", "c.d": "$gt", 'e"f': '"', g: "'; DROP TABLE x; --", $ne: null };
    const [match] = await store.insert([content("literal", literal), content("nested", { c: { d: "$gt" }, a: "x'y", where: "1", g: { $ne: 1 } })]);
    for (const [key, value] of Object.entries(literal))
      expect((await store.list({ filter: { metadata: { [key]: value } } })).items.map(row => row.id)).toEqual([match]);
    expect((await store.list({ filter: { metadata: literal } })).items.map(row => row.id)).toEqual([match]);
    expect((await store.list({ filter: { metadata: { "c.d": "x" } } })).items).toEqual([]);
    expect(await store.delete({ filter: { metadata: { "a'b": "x'y" } } })).toBe(1);
    expect((await store.list()).items.map(row => row.content.text)).toEqual(["nested"]);
  });
});
