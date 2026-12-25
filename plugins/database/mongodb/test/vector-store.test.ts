import { describe, expect, it, vi } from "vitest";
import { MongoServerError, type Db } from "mongodb";
import { z } from "zod";
import { BeavoryRagError, type VectorFilter } from "@beavory/rag";
import { MongoDBVectorStore } from "../src/vector.js";

function fixture(metadataSchema?: z.ZodType<any, any>) {
  const collections = new Map<string, any>(), created: string[] = [];
  const client = { startSession: vi.fn(), connect: vi.fn(), close: vi.fn() };
  const session = {
    withTransaction: vi.fn(async (action: () => Promise<unknown>) => {
      const snapshots = new Map([...collections].map(([name, c]) => [name, structuredClone(c.rows)]));
      try { return await action(); }
      catch (error) { for (const [name, rows] of snapshots) collections.get(name).rows = rows; throw error; }
    }),
    endSession: vi.fn().mockResolvedValue(undefined),
  };
  client.startSession.mockReturnValue(session);
  const matches = (row: any, filter: any): boolean => Object.entries(filter).every(([key, value]: any) => {
    if (key === "$text") return true;
    if (key === "$or") return value.some((one: any) => matches(row, one));
    if (value?.$ne) return row[key] !== value.$ne;
    if (value?.$in) return value.$in.includes(row[key]);
    if (value?.$all) return value.$all.every((v: string) => row[key].includes(v));
    if (value?.$gt !== undefined) return row[key] > value.$gt;
    return row[key] === value;
  });
  const db = {
    client, createCollection: vi.fn(async (name: string) => { created.push(name); }),
    listCollections: vi.fn(({ name }: any) => ({ toArray: async () => created.filter(one => name.$in.includes(one)).map(name => ({ name, type: "collection" })) })),
    collection: vi.fn((name: string) => {
      if (!collections.has(name)) {
        const c: any = {
          collectionName: name, rows: [], searchIndexes: [], ownIndexes: [], pipeline: [], results: [],
          indexes: vi.fn(async () => c.ownIndexes),
          createIndexes: vi.fn(async (indexes: any[]) => { c.ownIndexes.push(...indexes); }),
          insertOne: vi.fn(async (row: any) => { c.rows.push(structuredClone(row)); }),
          findOne: vi.fn(async (filter: any) => structuredClone(c.rows.find((r: any) => matches(r, filter)) ?? null)),
          updateOne: vi.fn(async (filter: any, update: any) => {
            let row = c.rows.find((r: any) => matches(r, filter));
            if (!row) { row = { ...filter, ...update.$setOnInsert }; c.rows.push(row); }
            Object.assign(row, update.$set); for (const [key, value] of Object.entries(update.$inc ?? {})) row[key] += value;
            return { matchedCount: 1 };
          }),
          insertMany: vi.fn(async (rows: any[]) => { c.rows.push(...structuredClone(rows)); }),
          find: vi.fn((filter: any = {}) => {
            let rows = c.rows.filter((r: any) => matches(r, filter));
            const cursor: any = {
              sort: vi.fn(() => cursor), skip: vi.fn((n: number) => { rows = rows.slice(n); return cursor; }),
              limit: vi.fn((n: number) => { rows = rows.slice(0, n); return cursor; }), toArray: vi.fn(async () => structuredClone(rows))
            };
            return cursor;
          }),
          deleteMany: vi.fn(async (filter: any) => { const count = c.rows.length; c.rows = c.rows.filter((r: any) => !matches(r, filter)); return { deletedCount: count - c.rows.length }; }),
          listSearchIndexes: vi.fn(() => ({ toArray: async () => c.searchIndexes })),
          createSearchIndex: vi.fn(async (index: any) => { c.searchIndexes.push({ ...index, latestDefinition: index.definition, queryable: false, status: "READY" }); return index.name; }),
          aggregate: vi.fn((pipeline: any[]) => { c.pipeline = pipeline; return { toArray: async () => c.results }; }),
        };
        collections.set(name, c);
      }
      return collections.get(name);
    })
  };
  const embedding = { ref: { providerId: "test", modelId: "v1" }, embedDocuments: vi.fn(async (contents: readonly unknown[]) => contents.map(() => [1, 0])), embedQuery: vi.fn(async () => [1, 0]) };
  const store = new MongoDBVectorStore({ database: db as unknown as Db, embedding, ...(metadataSchema ? { metadataSchema } : {}) });
  const content = { text: "hello world", format: "text" as const, metadata: { "a.$b": null, nested: { a: 1 } }, source: { uri: "doc", page: 1 } };
  const data = () => [...collections.values()].find(c => c.collectionName.startsWith("v_"));
  return { store, db, collections, client, session, embedding, content, data };
}

describe("MongoDBVectorStore", () => {
  it("initializes only vector collections without creating state collections", async () => {
    const f = fixture();
    expect(f.db.createCollection).not.toHaveBeenCalled();
    await f.store.info();
    expect(f.db.createCollection.mock.calls.map(call => call[0])).toEqual(["schema", "vector_collections", expect.stringMatching(/^v_[0-9a-f]{40}$/)]);
  });

  it("retains originals, freezes identity and allocates ordered atomic batches without Search", async () => {
    const f = fixture();
    expect(await f.store.info()).toMatchObject({ collection: "default", dimensions: null });
    const ids = await f.store.insert([f.content, { ...f.content, text: "second" }]);
    expect(ids).toHaveLength(2);
    expect(await f.store.get(ids[0]!)).toMatchObject({ id: ids[0], content: f.content, vector: [1, 0] });
    expect((await f.store.list()).items.map(r => r.id)).toEqual(ids);
    expect(await f.store.info()).toMatchObject({ dimensions: 2 });
    expect(f.data().rows[0].filterTokens).toContain('["metadata","a.$b",null]');
    expect(f.data().rows[0].filterTokens).not.toContain('["metadata","nested",{"a":1}]');
    expect(f.data().createSearchIndex).not.toHaveBeenCalled();
    // One for the opening, one for the insert.
    expect(f.session.endSession).toHaveBeenCalledTimes(2);
    await f.store.close(); await f.store.close();
    await expect(f.store.get(ids[0]!)).rejects.toMatchObject({ code: "Disposed" });
    expect(f.client.connect).not.toHaveBeenCalled(); expect(f.client.close).not.toHaveBeenCalled();
  });

  it("rolls metadata back on bulk failure and preserves native error identity", async () => {
    const f = fixture(); await f.store.info();
    const error = new MongoServerError({ message: "duplicate", code: 11000 }); f.data().insertMany.mockRejectedValueOnce(error);
    await expect(f.store.insert([f.content])).rejects.toBe(error);
    expect(await f.store.info()).toMatchObject({ dimensions: null });
    expect((await f.store.list()).items).toEqual([]);
    expect(f.session.endSession).toHaveBeenCalledTimes(2);
    await f.store.insert([f.content]);
    expect(f.data().rows[0].sequence).toBe(1);
  });

  it("snapshots content and rejects changed identity after provider await", async () => {
    const f = fixture(); let finish!: (v: number[][]) => void;
    f.embedding.embedDocuments.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const inserting = f.store.insert([f.content]);
    await vi.waitFor(() => expect(f.embedding.embedDocuments).toHaveBeenCalled());
    f.content.text = "mutated"; f.embedding.ref.modelId = "v2"; finish([[1, 0]]);
    await expect(inserting).rejects.toMatchObject({ code: "InvalidConfiguration" });
    expect(f.data().rows).toEqual([]);
    expect(f.embedding.embedDocuments.mock.calls[0]![0][0]).toMatchObject({ text: "hello world" });
  });

  it("uses typed AND tokens for list and delete without interpreting arbitrary keys", async () => {
    const f = fixture(); const ids = await f.store.insert([f.content, { ...f.content, metadata: {} }]);
    expect((await f.store.list({ filter: { metadata: { "a.$b": null }, source: { page: 1 } } })).items.map(r => r.id)).toEqual([ids[0]]);
    expect(await f.store.delete({ filter: { metadata: { "a.$b": null } } })).toBe(1);
    expect((await f.store.list()).items.map(r => r.id)).toEqual([ids[1]]);
  });

  it("checks vector index readiness each call, filters before exact topK and approximates unfiltered search", async () => {
    const f = fixture(); const [id] = await f.store.insert([f.content]);
    await expect(f.store.search("hello")).rejects.toMatchObject({ code: "InvalidState" });
    expect(f.embedding.embedQuery).not.toHaveBeenCalled();
    const index = f.data().searchIndexes[0]; expect(index.type).toBe("vectorSearch"); index.queryable = true;
    delete index.type;
    f.data().results = [{ _id: id, score: 0.75 }, { _id: "deleted", score: 1 }];
    const result = await f.store.search("hello", { topK: 2, scoreThreshold: 0.5, filter: { metadata: { "a.$b": null } } });
    expect(result).toEqual([expect.objectContaining({ id, score: 0.5, content: f.content })]);
    expect(f.data().pipeline[0]).toEqual({ $vectorSearch: expect.objectContaining({ exact: true, limit: 2, filter: { $and: [{ filterTokens: { $eq: '["metadata","a.$b",null]' } }] } }) });
    expect(f.data().pipeline[0].$vectorSearch).not.toHaveProperty("numCandidates");
    index.queryable = false;
    await expect(f.store.search("hello")).rejects.toMatchObject({ code: "InvalidState" });
    index.queryable = true; index.status = "BUILDING";
    await expect(f.store.search("hello")).rejects.toMatchObject({ code: "InvalidState" });
    index.status = "READY";
    index.latestDefinitionVersion = { version: 2 };
    index.statusDetail = [{ status: "READY", queryable: true, mainIndex: { status: "READY", queryable: true, definitionVersion: { version: 1 } } }];
    await expect(f.store.search("hello")).rejects.toMatchObject({ code: "InvalidState" });
    index.statusDetail[0].mainIndex.definitionVersion.version = 2;
    await expect(f.store.search("hello")).resolves.toHaveLength(1);
    expect(f.data().pipeline[0].$vectorSearch).toMatchObject({ exact: false, limit: 5, numCandidates: 100 });
    await f.store.search("hello", { topK: 1000 });
    expect(f.data().pipeline[0].$vectorSearch).toMatchObject({ exact: false, limit: 1000, numCandidates: 10000 });
    await expect(f.store.search("hello", { topK: 1001 })).rejects.toMatchObject({ code: "InvalidConfiguration" });
    index.latestDefinition = { fields: [] };
    await expect(f.store.search("hello")).rejects.toMatchObject({ code: "InvalidConfiguration" });
    expect(f.data().createSearchIndex).toHaveBeenCalledOnce();
  });

  it("uses explicit BM25/token mapping and never embeds lexical searches", async () => {
    const f = fixture(); await f.store.insert([f.content]);
    await expect(f.store.searchText("hello")).rejects.toMatchObject({ code: "InvalidState" });
    const index = f.data().searchIndexes[0]; expect(index.definition.mappings.fields.text.similarity).toEqual({ type: "bm25" }); index.queryable = true;
    await f.store.searchText("hello -world", { filter: { source: { page: 1 } } });
    expect(f.data().pipeline[0].$search.compound.filter).toEqual([{ equals: { path: "filterTokens", value: '["source","page",1]' } }]);
    await f.store.searchNative('hello -world "phrase"');
    expect(f.data().createIndexes).toHaveBeenLastCalledWith([{ key: { _fts: "text", _ftsx: 1 }, weights: { text: 1 }, name: "native", default_language: "none" }]);
    expect(f.embedding.embedQuery).not.toHaveBeenCalled();
    // One for the opening, one for the insert.
    expect(f.session.withTransaction).toHaveBeenCalledTimes(2);
  });

  it("accepts MongoDB's explicit default string mapping and rejects changed scoring fields", async () => {
    const f = fixture(); await f.store.insert([f.content]);
    await expect(f.store.searchText("hello")).rejects.toMatchObject({ code: "InvalidState" });
    const index = f.data().searchIndexes[0];
    index.latestDefinition = structuredClone(index.definition);
    Object.assign(index.latestDefinition.mappings.fields.text, { indexOptions: "offsets", store: true, norms: "include" });
    index.queryable = true;
    await expect(f.store.searchText("hello")).resolves.toEqual([]);
    index.latestDefinition.mappings.fields.text.norms = "omit";
    await expect(f.store.searchText("hello")).rejects.toMatchObject({ code: "InvalidConfiguration" });
  });

  it("rejects oversized tokens and invalid options before any provider I/O", async () => {
    const f = fixture();
    await expect(f.store.insert([{ ...f.content, metadata: { huge: "é".repeat(17000) } }])).rejects.toMatchObject({ code: "InvalidData" });
    await expect(f.store.search("x", { scoreThreshold: 2 })).rejects.toMatchObject({ code: "InvalidConfiguration" });
    await expect(f.store.list({ filter: { metadata: { bad: [] } } } as any)).rejects.toMatchObject({ code: "InvalidConfiguration" });
    await expect(f.store.list({ filter: { metadata: { huge: "é".repeat(17000) } } })).rejects.toMatchObject({ code: "InvalidConfiguration" });
    for (const options of [null, { limit: 0 }, { limit: 201 }, { limit: "1" }, { cursor: 1 }, { offset: 1 }])
      await expect(f.store.list(options as never)).rejects.toMatchObject({ code: "InvalidConfiguration" });
    for (const selector of [{}, { ids: [] }, { ids: [""] }, { filter: {} }, { ids: ["a"], filter: { source: { page: 1 } } }])
      await expect(f.store.delete(selector as never)).rejects.toMatchObject({ code: "InvalidConfiguration" });
    for (const options of [null, { topK: 0 }, { filter: { metadata: { x: undefined } } }, { scoreThreshold: 0.5 }])
      await expect(f.store.searchText("x", options as never)).rejects.toMatchObject({ code: "InvalidConfiguration" });
    expect(f.embedding.embedDocuments).not.toHaveBeenCalled(); expect(f.embedding.embedQuery).not.toHaveBeenCalled();
  });

  it("accepts a concurrent compatible search-index creator and preserves other native errors", async () => {
    const f = fixture(); await f.store.insert([f.content]);
    f.data().createSearchIndex.mockImplementationOnce(async (index: any) => {
      f.data().searchIndexes.push({ ...index, latestDefinition: index.definition, queryable: true, status: "READY" });
      throw new MongoServerError({ message: "index already exists", code: 68 });
    });
    expect(await f.store.search("hello")).toEqual([]);
    const missingSearch = new MongoServerError({ message: "Search not enabled", code: 31082 });
    f.data().listSearchIndexes.mockImplementationOnce(() => ({ toArray: async () => { throw missingSearch; } }));
    f.embedding.embedQuery.mockClear();
    await expect(f.store.search("hello")).rejects.toBe(missingSearch);
    expect(f.embedding.embedQuery).not.toHaveBeenCalled();
  });

  it("rejects different dimensions without changing committed data and always passes the session", async () => {
    const f = fixture(); await f.store.insert([f.content]);
    f.embedding.embedDocuments.mockResolvedValueOnce([[1, 0, 0]]);
    await expect(f.store.insert([f.content])).rejects.toMatchObject({ code: "InvalidData" });
    expect((await f.store.list()).items).toHaveLength(1);
    expect(f.data().insertMany).toHaveBeenCalledWith(expect.any(Array), { session: f.session, ordered: true });
    expect(f.session.withTransaction).toHaveBeenLastCalledWith(expect.any(Function), {
      readConcern: { level: "snapshot" }, writeConcern: { w: "majority" }, readPreference: "primary",
    });
    expect(f.session.endSession).toHaveBeenCalledTimes(3);
  });

  it("keeps namespaces and logical collections isolated and refuses a mismatched saved model", async () => {
    const f = fixture(); await f.store.insert([f.content]);
    const namespaced = new MongoDBVectorStore({ database: f.db as unknown as Db, embedding: f.embedding, namespace: "other" });
    const other = new MongoDBVectorStore({ database: f.db as unknown as Db, embedding: f.embedding, collection: "other" });
    expect((await namespaced.list()).items).toEqual([]); expect((await other.list()).items).toEqual([]);
    expect([...f.collections.keys()]).toContain("other_vector_collections");
    const mismatch = new MongoDBVectorStore({ database: f.db as unknown as Db, embedding: { ...f.embedding, ref: { providerId: "test", modelId: "v2" } } });
    await expect(mismatch.info()).rejects.toMatchObject({ code: "InvalidConfiguration" });
    expect(f.client.close).not.toHaveBeenCalled();
  });

  it("preserves provider and transaction failures even if session cleanup fails", async () => {
    const f = fixture(); const providerError = new Error("provider");
    f.embedding.embedDocuments.mockRejectedValueOnce(providerError);
    await expect(f.store.insert([f.content])).rejects.toBe(providerError);
    // The one of the opening.
    expect(f.session.withTransaction).toHaveBeenCalledOnce();
    const driverError = new Error("write"); f.data().insertMany.mockRejectedValueOnce(driverError);
    f.session.endSession.mockRejectedValueOnce(new Error("cleanup"));
    await expect(f.store.insert([f.content])).rejects.toBe(driverError);
  });

  it.each(["", "invalid-name", "x.y", "1first", "x".repeat(64)])("validates namespace %j before touching database", namespace => {
    const f = fixture(); f.db.collection.mockClear();
    expect(() => new MongoDBVectorStore({ database: f.db as unknown as Db, embedding: f.embedding, namespace })).toThrow(expect.objectContaining({ code: "InvalidConfiguration" }));
    expect(f.db.collection).not.toHaveBeenCalled();
  });

  it("parses metadata with metadataSchema before any provider or database write and stores the output", async () => {
    const f = fixture(z.object({ team: z.string().transform(team => team.toUpperCase()), year: z.number().int() }));
    const error = await f.store.insert([
      { text: "good", format: "text", metadata: { team: "core", year: 2026 } },
      { text: "bad", format: "text", metadata: { team: 1, year: "x" } },
    ]).catch((error: unknown) => error);
    expect(BeavoryRagError.isInstance(error)).toBe(true);
    expect(error).toMatchObject({ code: "InvalidData", details: { target: "metadata", index: 1, issues: ["team: expected string", "year: expected number"] } });
    expect(f.embedding.embedDocuments).not.toHaveBeenCalled();
    expect(f.data().insertMany).not.toHaveBeenCalled();
    const [id] = await f.store.insert([{ text: "good", format: "text", metadata: { team: "core", year: 2026 } }]);
    expect((await f.store.get(id!))?.content.metadata).toEqual({ team: "CORE", year: 2026 });
    expect(f.data().rows[0].filterTokens).toContain('["metadata","team","CORE"]');
    expect((await f.store.list({ filter: { metadata: { team: "CORE" } } })).items.map(r => r.id)).toEqual([id]);
  });

  it("pages by keyset sequence with opaque cursors and rejects bad or foreign cursors as InvalidData", async () => {
    const f = fixture();
    const ids = await f.store.insert([1, 2, 3, 4, 5].map(n => ({ text: "r" + n, format: "text" as const, metadata: {} })));
    const seen: string[] = [];
    let page = await f.store.list({ limit: 2 });
    seen.push(...page.items.map(r => r.id));
    expect(page.nextCursor).toEqual(expect.any(String));
    await f.store.delete({ ids: [ids[0]!, ids[3]!] });
    const added = await f.store.insert([{ text: "n", format: "text", metadata: {} }]);
    while (page.nextCursor !== null) {
      page = await f.store.list({ limit: 2, cursor: page.nextCursor });
      seen.push(...page.items.map(r => r.id));
    }
    expect(seen).toEqual([ids[0], ids[1], ids[2], ids[4], ...added]);
    const all = await f.store.list({ limit: 4 });
    expect(all.items).toHaveLength(4);
    expect(all.nextCursor).toBeNull();
    const foreign = Buffer.from(JSON.stringify(["other", 1])).toString("base64url");
    for (const cursor of ["", "garbage", "2", foreign, Buffer.from(JSON.stringify(["default", 0])).toString("base64url")])
      await expect(f.store.list({ cursor })).rejects.toMatchObject({ code: "InvalidData" });
  });

  it("parses async metadataSchema refinements and transforms, and names target and index for non-object output", async () => {
    const f = fixture(z.object({ team: z.string().refine(async team => team !== "blocked").transform(async team => team.toUpperCase()) }));
    await expect(f.store.insert([{ text: "a", format: "text", metadata: { team: "core" } }, { text: "b", format: "text", metadata: { team: "blocked" } }]))
      .rejects.toMatchObject({ code: "InvalidData", details: { target: "metadata", issues: ["team: custom"], index: 1 } });
    expect(f.embedding.embedDocuments).not.toHaveBeenCalled();
    const [id] = await f.store.insert([{ text: "a", format: "text", metadata: { team: "core" } }]);
    expect((await f.store.get(id!))?.content.metadata).toEqual({ team: "CORE" });
    const arrays = fixture(z.any().transform(() => [1]));
    const error = await arrays.store.insert([{ text: "a", format: "text", metadata: {} }]).catch((error: unknown) => error);
    expect(BeavoryRagError.isInstance(error)).toBe(true);
    expect(error).toMatchObject({
      code: "InvalidData", message: "metadata does not match its schema: result: expected object",
      details: { target: "metadata", issues: ["result: expected object"], index: 0 }
    });
    expect(arrays.data().insertMany).not.toHaveBeenCalled();
  });

  const UNSTORABLE = ["value: expected text without U+0000 or lone surrogates"];

  it("rejects a batch whose last content holds U+0000 or an oversized filter value before embedding", async () => {
    const f = fixture();
    await expect(f.store.insert([f.content, { ...f.content, metadata: { note: "a\u0000b" } }])).rejects.toMatchObject({
      code: "InvalidData", details: { target: "metadata", issues: UNSTORABLE, index: 1 },
    });
    await expect(f.store.insert([f.content, { ...f.content, metadata: { note: "x".repeat(40000) } }])).rejects.toMatchObject({
      code: "InvalidData", details: { target: "metadata", index: 1 },
    });
    expect(f.embedding.embedDocuments).not.toHaveBeenCalled();
    expect((await f.store.list()).items).toEqual([]);
  });

  it("rejects lone surrogates in text, metadata keys and source, and in queries", async () => {
    const f = fixture();
    for (const bad of [{ ...f.content, text: "a\uD800b" }, { ...f.content, metadata: { ["k\uDC00"]: 1 } }, { ...f.content, source: { uri: "doc\uD800" } }])
      await expect(f.store.insert([bad])).rejects.toMatchObject({ code: "InvalidData", details: { issues: UNSTORABLE, index: 0 } });
    for (const query of ["a\u0000", "a\uD800"])
      for (const search of [f.store.search, f.store.searchText, f.store.searchNative])
        await expect(search.call(f.store, query)).rejects.toMatchObject({ code: "InvalidData", details: { target: "input", issues: UNSTORABLE } });
    expect(f.embedding.embedDocuments).not.toHaveBeenCalled();
    expect(f.embedding.embedQuery).not.toHaveBeenCalled();
  });

  it("limits topK to 1000 and vectors to 8192 dimensions", async () => {
    const f = fixture();
    for (const search of [f.store.search, f.store.searchText, f.store.searchNative])
      await expect(search.call(f.store, "q", { topK: 1001 })).rejects.toMatchObject({ code: "InvalidConfiguration" });
    f.embedding.embedDocuments.mockImplementationOnce(async contents => contents.map(() => Array.from({ length: 8193 }, () => 1)));
    await expect(f.store.insert([f.content])).rejects.toMatchObject({ code: "InvalidData" });
    expect((await f.store.list()).items).toEqual([]);
    expect((await f.store.info()).dimensions).toBeNull();
  });

  it("rejects every call with Disposed after close", async () => {
    const f = fixture();
    await f.store.close(); await f.store.close();
    for (const call of [
      () => f.store.insert([f.content]), () => f.store.info(), () => f.store.get("id"), () => f.store.list(), () => f.store.search("a"),
      () => f.store.searchText("a"), () => f.store.searchNative("a"), () => f.store.delete({ ids: ["id"] }),
    ])
      await expect(call()).rejects.toSatisfy(error => BeavoryRagError.isInstance(error) && error.code === "Disposed");
  });

  it("rejects filters with unstorable text or an oversized token as InvalidConfiguration", async () => {
    const f = fixture();
    for (const filter of [
      { metadata: { note: "a\u0000b" } }, { metadata: { ["k\uD800"]: 1 } }, { source: { uri: "doc\uDC00" } },
      { metadata: { note: "x".repeat(40000) } }, { source: { uri: "u".repeat(40000) } },
    ] as VectorFilter[])
      for (const call of [() => f.store.list({ filter }), () => f.store.search("a", { filter }), () => f.store.searchText("a", { filter }),
      () => f.store.searchNative("a", { filter }), () => f.store.delete({ filter })])
        await expect(call()).rejects.toMatchObject({ code: "InvalidConfiguration" });
    expect(f.db.createCollection).not.toHaveBeenCalled();
  });

  it("rejects an oversized source value and unstorable metadataSchema output before embedding", async () => {
    const f = fixture();
    await expect(f.store.insert([{ ...f.content, source: { uri: "u".repeat(40000) } }])).rejects.toMatchObject({
      code: "InvalidData", details: { target: "input", index: 0 },
    });
    const parsed = fixture(z.object({ note: z.string().transform(note => note + "\u0000") }));
    await expect(parsed.store.insert([{ ...parsed.content, metadata: { note: "x" } }])).rejects.toMatchObject({
      code: "InvalidData", details: { target: "metadata", issues: UNSTORABLE, index: 0 },
    });
    expect(f.embedding.embedDocuments).not.toHaveBeenCalled();
    expect(parsed.embedding.embedDocuments).not.toHaveBeenCalled();
  });
});
