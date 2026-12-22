import { createTestDatabase } from "./database-fixture.js";
import { createTestStore, insert as insertVectors, search as searchVector } from "./embedding-fixture.js";
import { removeSqliteTestDirectory as rm } from "../../../../tests/helpers/sqlite-cleanup.js";
import DatabaseSync from "libsql";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { z } from "zod";
import { DocumentReader, DocumentSplitter, TessarRagError, type Content, type VectorFilter } from "@tessar/rag";
import { LibsqlVectorStore } from "../src/vector.js";
import * as sqlite from "../src/index.js";

const content = (text: string): Content => ({ text, format: "text", metadata: {} });
const open = (options = {}) => {
  const store = createTestStore({ filename: ":memory:", dimensions: 2, ...options });
  onTestFinished(() => store.close());
  return store;
};
async function file() {
  const directory = await mkdtemp(join(tmpdir(), "tessar-vector-"));
  onTestFinished(() => rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  return join(directory, "vectors.db");
}

it("accepts reader/splitter output directly and rediscovers IDs and UTC dates after reopening", async () => {
  const filename = await file();
  const contents = await new DocumentReader().load({ source: { text: "abcdef" } }).result();
  const chunks = new DocumentSplitter({ strategy: "character", maxSize: 3 }).chunk(contents);
  const store = open({ filename });
  const before = Date.now();
  const ids = await insertVectors(store, { contents: chunks, vectors: [[1, 2], [3, 4]] });
  const records = (await store.list()).items;
  expect(new Set(ids).size).toBe(2);
  expect(records.map(record => record.id)).toEqual(ids);
  expect(records.map(record => record.content)).toEqual(chunks);
  expect(records.map(record => record.vector)).toEqual([[1, 2], [3, 4]]);
  for (const record of records) {
    expect(record.id).toMatch(/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/);
    expect(record.createdAt).toMatch(/Z$/);
    expect(Date.parse(record.createdAt)).toBeGreaterThanOrEqual(before);
    expect(Date.parse(record.createdAt)).toBeLessThanOrEqual(Date.now());
  }
  await store.close();
  const reopened = open({ filename });
  expect((await reopened.list()).items).toEqual(records);
  expect(await reopened.get(records[0]!.id)).toEqual(records[0]);
  expect(await reopened.delete({ ids: [records[0]!.id] })).toBe(1);
  expect(await reopened.get(records[0]!.id)).toBeNull();
  expect(await reopened.get("missing")).toBeNull();
});

it("isolates collections and files, and refuses to change existing dimensions", async () => {
  const filename = await file();
  const a = open({ filename, collection: "a'; DROP TABLE nope;--" });
  const b = open({ filename, collection: "b" });
  const separate = open({ filename: filename + ".other" });
  const [id] = await insertVectors(a, { contents: [content("kept")], vectors: [[1, 2]] });
  expect(await b.get(id!)).toBeNull();
  expect(await b.delete({ ids: [id!] })).toBe(0);
  expect((await b.list()).items).toEqual([]);
  expect((await separate.list()).items).toEqual([]);
  const mismatched = open({ filename, collection: "a'; DROP TABLE nope;--", dimensions: 3 });
  await expect(mismatched.insert([content("wrong dimensions")])).rejects.toThrow(TessarRagError);
  expect((await a.get(id!))?.content.text).toBe("kept");
});

it("rejects text filters for list/delete without removing records", async () => {
  const store = open();
  await insertVectors(store, { contents: [content("keep")], vectors: [[1, 2]] });
  const filter = { text: "keep", metadata: { project: "handbook" } };
  await expect(store.list({ filter } as never)).rejects.toMatchObject({ code: "InvalidConfiguration" });
  await expect(store.delete({ filter } as never)).rejects.toMatchObject({ code: "InvalidConfiguration" });
  expect((await store.list()).items).toHaveLength(1);
});

it("filters saved source/metadata, pages in insertion order and deletes without retained IDs", async () => {
  const store = open();
  await insertVectors(store, {
    contents: [
      { ...content("literal %_ guide"), source: { uri: "file:///manual.pdf", page: 3 }, metadata: { kind: "manual", active: true, n: 1, absent: null } },
      { ...content("other guide"), source: { uri: "file:///manual.pdf", page: 4 }, metadata: { kind: "manual", active: false, n: "1" } },
      content("last"),
    ],
    vectors: [[1, 2], [2, 3], [3, 4]],
  });
  expect((await store.list({ filter: { source: { page: 4 } } })).items.map(r => r.content.text)).toEqual(["other guide"]);
  expect((await store.list({ filter: { metadata: { active: true, n: 1, absent: null } } })).items.length).toBe(1);
  expect((await store.list({ filter: { metadata: { n: "1" } } })).items.length).toBe(1);
  expect((await store.list({ filter: { metadata: { missing: null } } })).items).toEqual([]);
  const first = await store.list({ limit: 1 });
  expect(first.nextCursor).toEqual(expect.any(String));
  expect((await store.list({ limit: 1, cursor: first.nextCursor! })).items[0]?.content.text).toBe("other guide");
  expect(await store.delete({ filter: { source: { uri: "file:///manual.pdf" }, metadata: { kind: "manual" } } })).toBe(2);
  expect((await store.list()).items.map(r => r.content.text)).toEqual(["last"]);
  expect(await store.delete({ filter: { source: { uri: "' OR 1=1 --" } } })).toBe(0);
});

it("preserves JSON types and literal metadata keys in filter predicates", async () => {
  const store = open();
  await insertVectors(store, {
    contents: [
      { ...content("a"), metadata: { 'a".$': false, x: 0 } },
      { ...content("b"), metadata: { 'a".$': 0, x: false } },
    ], vectors: [[1, 2], [3, 4]]
  });
  expect((await store.list({ filter: { metadata: { 'a".$': false, x: 0 } } })).items.map(r => r.content.text)).toEqual(["a"]);
});

it.each([
  {}, { ids: [] }, { ids: [""] }, { ids: ["a"], filter: { text: "x" } },
  { filter: {} }, { filter: { text: "" } }, { filter: { source: {} } },
  { filter: { metadata: {} } }, { filter: { metadata: { n: {} } } },
  { filter: { typo: true } }, { filter: { source: { page: 0 } } },
])("rejects unsafe delete selectors without deleting anything: %j", async selector => {
  const store = open();
  await insertVectors(store, { contents: [content("keep")], vectors: [[1, 2]] });
  await expect(store.delete(selector as never)).rejects.toSatisfy(error =>
    TessarRagError.isInstance(error) && error.code === "InvalidConfiguration");
  expect((await store.list()).items.length).toBe(1);
});

it.each([
  { contents: [content("a")], vectors: [] },
  { contents: [content("a")], vectors: [[]] },
  { contents: [content("a")], vectors: [[NaN, 1]] },
  { contents: [content("a")], vectors: [new Array(2)] },
  { contents: [{ ...content("a"), metadata: { x: undefined } }], vectors: [[1, 2]] },
  { contents: [{ ...content("a"), source: { page: 0 } }], vectors: [[1, 2]] },
  { contents: [{ ...content("a"), position: { contentIndex: 0, start: 3, end: 1 } }], vectors: [[1, 2]] },
])("rejects invalid inserts before writing: %j", async input => {
  const store = open();
  await expect(insertVectors(store, input as never)).rejects.toBeInstanceOf(TessarRagError);
  expect((await store.list()).items).toEqual([]);
});

it("rolls back a late SQLite insert failure and retains the native error", async () => {
  const filename = await file();
  const store = open({ filename });
  const db = new DatabaseSync(filename);
  try {
    db.exec(`CREATE TRIGGER fail_second BEFORE INSERT ON tessar_vectors
      WHEN json_extract(NEW.content, '$.text')='reject'
      BEGIN SELECT RAISE(ABORT, 'late write failure'); END`);
    const error = await insertVectors(store, { contents: [content("first"), content("reject")], vectors: [[1, 2], [3, 4]] })
      .catch((error: unknown) => error);
    expect(error).toMatchObject({ code: "SQLITE_CONSTRAINT_TRIGGER", message: "late write failure" });
    expect(TessarRagError.isInstance(error)).toBe(false);
    expect((await store.list()).items).toEqual([]);
    expect(await store.searchText("first reject")).toEqual([]);
    expect(await insertVectors(store, { contents: [content("after")], vectors: [[1, 2]] })).toHaveLength(1);
  } finally { db.close(); }
});

it("validates configuration, pagination and closed handles", async () => {
  for (const configuration of [{ embedding: null }, { embedding: {} }, { collection: " " }, { database: null }, { unexpected: true }])
    expect(() => open(configuration)).toThrow(TessarRagError);
  const store = open();
  for (const query of [null, [], { limit: 0 }, { limit: 201 }, { limit: 1.5 }, { limit: null }, { limit: "1" }, { offset: 1 }, { cursor: null }, { cursor: 1 }, { order: "desc" }])
    await expect(store.list(query as never)).rejects.toSatisfy(error =>
      TessarRagError.isInstance(error) && error.code === "InvalidConfiguration");
  expect(await insertVectors(store, { contents: [], vectors: [] })).toEqual([]);
  await store.close();
  await store.close();
  await expect(store.list()).rejects.toMatchObject({ code: "Disposed" });
});

it("preserves caller data independently and coexists with agent state in the same file", async () => {
  const filename = await file();
  const backend = await sqlite.createLibsqlBackend({ database: createTestDatabase(filename)});
  try {
    const store = open({ filename });
    const original = { ...content("original"), metadata: { nested: { n: 1 } } };
    const vectors = [[1, 2]];
    const pending = insertVectors(store, { contents: [original], vectors });
    original.metadata.nested.n = 2;
    const [id] = await pending;
    vectors[0]![0] = 99;
    const saved = await store.get(id!);
    expect(saved?.content.metadata).toEqual({ nested: { n: 1 } });
    expect(saved?.vector).toEqual([1, 2]);
    const record = await backend.records.append({ namespace: "test", data: { ok: true } });
    await store.delete({ ids: [id!] });
    expect(await backend.records.get("test", record.id)).toEqual(record);
  } finally { await backend.close(); }
});

it("keeps native SQLite errors for unavailable database paths", async () => {
  const filename = await file();
  let error: unknown;
  try { open({ filename: join(filename, "missing", "db.sqlite") }); }
  catch (caught) { error = caught; }
  expect(error).toBeInstanceOf(Error);
  expect((error as Error).message).toMatch(/open|connection/i);
  expect(TessarRagError.isInstance(error)).toBe(false);
});

const fixtureEmbedding = () => ({
  ref: { providerId: "fixture", modelId: "model" },
  embedDocuments: vi.fn(async (input: readonly unknown[]) => input.map(() => [1, 0])),
  embedQuery: vi.fn(async () => [1, 0]),
});

it("parses metadata with metadataSchema before embedding or writing, and stores the output", async () => {
  const embedding = fixtureEmbedding();
  const store = new LibsqlVectorStore({
    database: createTestDatabase(":memory:"), embedding,
    metadataSchema: z.object({ team: z.string().transform(team => team.toUpperCase()), year: z.number().int() }),
  });
  onTestFinished(() => store.close());
  const error = await store.insert([
    { ...content("good"), metadata: { team: "core", year: 2026 } },
    { ...content("bad"), metadata: { team: 1, year: "x" } as never },
  ]).catch((error: unknown) => error);
  expect(TessarRagError.isInstance(error)).toBe(true);
  expect(error).toMatchObject({
    code: "InvalidData",
    details: { target: "metadata", index: 1, issues: ["team: expected string", "year: expected number"] },
  });
  expect(JSON.stringify((error as TessarRagError).details)).not.toContain('"x"');
  expect(embedding.embedDocuments).not.toHaveBeenCalled();
  expect((await store.list()).items).toEqual([]);
  const [id] = await store.insert([{ ...content("good"), metadata: { team: "core", year: 2026 } }]);
  const saved = await store.get(id!);
  const team: string = saved!.content.metadata.team;
  expect(team).toBe("CORE");
  expect((await store.list({ filter: { metadata: { team: "CORE" } } })).items.map(record => record.id)).toEqual([id]);
  expect(await store.searchText("good", { filter: { metadata: { year: 2026 } } })).toHaveLength(1);
  expect(() => new LibsqlVectorStore({ database: createTestDatabase(":memory:"), embedding, metadataSchema: {} as never }))
    .toThrow(expect.objectContaining({ code: "InvalidConfiguration" }));
});

it("pages every record exactly once by keyset with inserts and deletes between pages", async () => {
  const store = open();
  const initial = await insertVectors(store, { contents: Array.from({ length: 5 }, (_, i) => content("r" + i)), vectors: Array.from({ length: 5 }, () => [1, 2]) });
  const seen: string[] = [];
  let page = await store.list({ limit: 2 });
  seen.push(...page.items.map(record => record.id));
  expect(page.nextCursor).toEqual(expect.any(String));
  // Between pages: delete a seen and an unseen record, insert two new ones.
  await store.delete({ ids: [initial[0]!, initial[3]!] });
  const added = await insertVectors(store, { contents: [content("n0"), content("n1")], vectors: [[1, 2], [1, 2]] });
  while (page.nextCursor !== null) {
    page = await store.list({ limit: 2, cursor: page.nextCursor });
    seen.push(...page.items.map(record => record.id));
  }
  expect(page.items.length).toBeGreaterThan(0);
  expect(new Set(seen).size).toBe(seen.length);
  expect(seen).toEqual([initial[0], initial[1], initial[2], initial[4], ...added]);
  // A full last page has no cursor to an empty page.
  const exact = await store.list({ limit: 5 });
  expect(exact.items).toHaveLength(5);
  expect(exact.nextCursor).toBeNull();
});

it("defaults list to 50 records, accepts 200 and rejects bad or foreign cursors as InvalidData", async () => {
  const filename = await file();
  const store = open({ filename });
  await insertVectors(store, { contents: Array.from({ length: 51 }, (_, i) => content("r" + i)), vectors: Array.from({ length: 51 }, () => [1, 2]) });
  const first = await store.list();
  expect(first.items).toHaveLength(50);
  expect(first.nextCursor).toEqual(expect.any(String));
  const last = await store.list({ cursor: first.nextCursor! });
  expect(last.items.map(record => record.content.text)).toEqual(["r50"]);
  expect(last.nextCursor).toBeNull();
  expect((await store.list({ limit: 200 })).items).toHaveLength(51);
  const other = open({ filename, collection: "other" });
  await insertVectors(other, { contents: [content("a"), content("b")], vectors: [[1, 2], [1, 2]] });
  const foreign = (await other.list({ limit: 1 })).nextCursor!;
  const forged = Buffer.from(JSON.stringify(["default", 1.5])).toString("base64url");
  for (const cursor of ["", "garbage", "1", "50", foreign, forged, first.nextCursor + "=", first.nextCursor!.slice(1)])
    await expect(store.list({ cursor })).rejects.toSatisfy(error =>
      TessarRagError.isInstance(error) && error.code === "InvalidData");
});

it("matches metadata filter keys and values with quote, dollar and dot characters literally", async () => {
  const store = open();
  const literal = { "a'b": "x'y", $where: "1", "c.d": "$gt", 'e"f': '"', "g": "'; DROP TABLE tessar_vectors; --" };
  const [match] = await insertVectors(store, {
    contents: [
      { ...content("literal"), metadata: literal },
      { ...content("nested"), metadata: { c: { d: "$gt" }, a: "x'y", where: "1" } },
    ], vectors: [[1, 2], [1, 2]],
  });
  for (const [key, value] of Object.entries(literal))
    expect((await store.list({ filter: { metadata: { [key]: value } } })).items.map(record => record.id)).toEqual([match]);
  expect((await store.list({ filter: { metadata: literal } })).items.map(record => record.id)).toEqual([match]);
  expect((await store.list({ filter: { metadata: { "c.d": "x" } } })).items).toEqual([]);
  expect(await store.delete({ filter: { metadata: { "a'b": "x'y" } } })).toBe(1);
  expect((await store.list()).items.map(record => record.content.text)).toEqual(["nested"]);
});

it("parses async metadataSchema refinements and transforms, and names target and index for non-object output", async () => {
  const embedding = fixtureEmbedding();
  const store = new LibsqlVectorStore({
    database: createTestDatabase(":memory:"), embedding,
    metadataSchema: z.object({ team: z.string().refine(async team => team !== "blocked").transform(async team => team.toUpperCase()) }),
  });
  onTestFinished(() => store.close());
  await expect(store.insert([{ ...content("a"), metadata: { team: "core" } }, { ...content("b"), metadata: { team: "blocked" } }]))
    .rejects.toSatisfy(error => TessarRagError.isInstance(error) && error.code === "InvalidData"
      && JSON.stringify(error.details) === JSON.stringify({ target: "metadata", issues: ["team: custom"], index: 1 }));
  expect(embedding.embedDocuments).not.toHaveBeenCalled();
  const [id] = await store.insert([{ ...content("a"), metadata: { team: "core" } }]);
  expect((await store.get(id!))?.content.metadata).toEqual({ team: "CORE" });
  const arrays = new LibsqlVectorStore({ database: createTestDatabase(":memory:"), embedding, metadataSchema: z.any().transform(() => [1]) as never });
  onTestFinished(() => arrays.close());
  await expect(arrays.insert([content("a"), content("b")])).rejects.toSatisfy(error => TessarRagError.isInstance(error)
    && error.code === "InvalidData" && error.message === "metadata does not match its schema: result: expected object"
    && JSON.stringify(error.details) === JSON.stringify({ target: "metadata", issues: ["result: expected object"], index: 0 }));
  expect((await arrays.list()).items).toEqual([]);
});

const UNSTORABLE = ["value: expected text without U+0000 or lone surrogates"];
const contract = () => {
  const embedding = fixtureEmbedding();
  const store = new LibsqlVectorStore({ database: createTestDatabase(":memory:"), embedding });
  onTestFinished(() => store.close());
  return { embedding, store };
};

it("rejects a batch whose last content holds U+0000 or an oversized filter value before embedding", async () => {
  const { embedding, store } = contract();
  const good = { ...content("good"), metadata: { note: "fine" } };
  await expect(store.insert([good, { ...good, metadata: { note: "a\u0000b" } }])).rejects.toMatchObject({
    code: "InvalidData", details: { target: "metadata", issues: UNSTORABLE, index: 1 },
  });
  await expect(store.insert([good, { ...good, metadata: { note: "x".repeat(40000) } }])).rejects.toMatchObject({
    code: "InvalidData", details: { target: "metadata", index: 1 },
  });
  await expect(store.insert([{ ...good, source: { uri: "u".repeat(40000) } }])).rejects.toMatchObject({
    code: "InvalidData", details: { target: "input", index: 0 },
  });
  expect(embedding.embedDocuments).not.toHaveBeenCalled();
  expect((await store.list()).items).toEqual([]);
});

it("rejects lone surrogates in text, metadata keys and source, and in queries", async () => {
  const { embedding, store } = contract();
  for (const bad of [
    { ...content("a\uD800b") },
    { ...content("a"), metadata: { ["k\uDC00"]: 1 } },
    { ...content("a"), source: { uri: "doc\uD800" } },
  ])
    await expect(store.insert([bad])).rejects.toMatchObject({ code: "InvalidData", details: { issues: UNSTORABLE, index: 0 } });
  expect(embedding.embedDocuments).not.toHaveBeenCalled();
  await store.insert([content("a")]);
  for (const query of ["a\u0000", "a\uD800"]) {
    await expect(store.search(query)).rejects.toMatchObject({ code: "InvalidData", details: { target: "input", issues: UNSTORABLE } });
    await expect(store.searchText(query)).rejects.toMatchObject({ code: "InvalidData", details: { target: "input", issues: UNSTORABLE } });
  }
  expect(embedding.embedQuery).not.toHaveBeenCalled();
});

it("checks metadataSchema output for unstorable text", async () => {
  const embedding = fixtureEmbedding();
  const store = new LibsqlVectorStore({
    database: createTestDatabase(":memory:"), embedding, metadataSchema: z.object({ note: z.string().transform(note => note + "\u0000") }),
  });
  onTestFinished(() => store.close());
  await expect(store.insert([{ ...content("a"), metadata: { note: "x" } }])).rejects.toMatchObject({
    code: "InvalidData", details: { target: "metadata", issues: UNSTORABLE, index: 0 },
  });
  expect(embedding.embedDocuments).not.toHaveBeenCalled();
});

it("limits topK to 1000 and vectors to 65536 dimensions", async () => {
  const { embedding, store } = contract();
  await expect(store.search("q", { topK: 1001 })).rejects.toMatchObject({ code: "InvalidConfiguration" });
  await expect(store.searchText("q", { topK: 1001 })).rejects.toMatchObject({ code: "InvalidConfiguration" });
  expect(await store.search("q", { topK: 1000 })).toEqual([]);
  embedding.embedDocuments.mockImplementationOnce(async input => input.map(() => Array.from({ length: 65537 }, () => 1)));
  await expect(store.insert([content("wide")])).rejects.toMatchObject({ code: "InvalidData" });
  expect((await store.list()).items).toEqual([]);
  expect((await store.info()).dimensions).toBeNull();
});

it("rejects every call with Disposed after close, and close stays idempotent", async () => {
  const { store } = contract();
  const [id] = await store.insert([content("a")]);
  await store.close();
  await store.close();
  for (const call of [
    () => store.insert([content("b")]), () => store.info(), () => store.get(id!), () => store.list(),
    () => store.search("a"), () => store.searchText("a"), () => store.delete({ ids: [id!] }),
  ])
    await expect(call()).rejects.toSatisfy(error => TessarRagError.isInstance(error) && error.code === "Disposed");
});

it("rejects filters with unstorable text or an oversized token as InvalidConfiguration", async () => {
  const { store } = contract();
  await store.insert([content("a")]);
  for (const filter of [
    { metadata: { note: "a\u0000b" } }, { metadata: { ["k\uD800"]: 1 } }, { source: { uri: "doc\uDC00" } },
    { metadata: { note: "x".repeat(40000) } }, { source: { uri: "u".repeat(40000) } },
  ] as VectorFilter[]) {
    await expect(store.list({ filter })).rejects.toMatchObject({ code: "InvalidConfiguration" });
    await expect(store.search("a", { filter })).rejects.toMatchObject({ code: "InvalidConfiguration" });
    await expect(store.searchText("a", { filter })).rejects.toMatchObject({ code: "InvalidConfiguration" });
    await expect(store.delete({ filter })).rejects.toMatchObject({ code: "InvalidConfiguration" });
  }
  expect((await store.list()).items).toHaveLength(1);
});
