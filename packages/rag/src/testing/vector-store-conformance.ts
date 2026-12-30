import { describe, expect, it, vi } from "vitest";
import type { EmbeddingModel } from "../embedding/types.js";
import type { Content } from "../ingestion/types.js";
import type { VectorStore } from "../vector-store/types.js";
import { BeavoryRagError } from "../errors.js";
import { MockEmbedding } from "./mock-embedding.js";

/** Vector length of the suite's embedding model. */
const DIMENSIONS = 16;
const MAX_TOP_K = 1000;
const MAX_LIST_LIMIT = 200;
/** One more byte than MongoDB Search's term limit, which every store keeps for filter tokens. */
const OVERSIZED_TOKEN_TEXT = "x".repeat(32767);
/** The test allowance when `settle` is given: an asynchronous search index can take minutes to build. */
const SETTLE_TEST_TIMEOUT_MS = 300_000;
const UNSTORABLE_ISSUE = "value: expected text without U+0000 or lone surrogates";
const FILTER_TOKEN_ISSUE = "value: expected a filter token of at most 32766 UTF-8 bytes";
const TARGET = { INPUT: "input", METADATA: "metadata" } as const;
const ERROR_CODE = {
  INVALID_CONFIGURATION: "InvalidConfiguration",
  INVALID_DATA: "InvalidData",
  DISPOSED: "Disposed",
} as const;

export interface VectorStoreConformanceOptions {
  /**
   * Waits until searches reflect every insert and delete; for stores whose search index is asynchronous.
   * When given, each test may run for up to 5 minutes instead of the runner's `testTimeout`.
   */
  settle?(store: VectorStore): Promise<void>;
  /** The store's largest vector length; when given, longer vectors must reject `InvalidData`. Omit it for a store without a maximum. */
  maxDimensions?: number;
}

const content = (text: string, metadata: Content["metadata"] = {}): Content => ({ text, format: "text", metadata });
const code = (value: string) => expect.objectContaining({ code: value });
/** R3 shape: the target and the fixed issue, never the rejected value. */
const invalidData = (target: string, issue: string, extra: Record<string, unknown> = {}) =>
  expect.objectContaining({ code: ERROR_CODE.INVALID_DATA, details: expect.objectContaining({ target, issues: [issue], ...extra }) });

async function listAll(store: VectorStore): Promise<string[]> {
  const ids: string[] = [];
  let cursor: string | undefined;
  do {
    const page = await store.list({ limit: MAX_LIST_LIMIT, ...(cursor === undefined ? {} : { cursor }) });
    ids.push(...page.items.map(record => record.id));
    cursor = page.nextCursor ?? undefined;
  } while (cursor !== undefined);
  return ids;
}

/**
 * Shared behavior every VectorStore implementation must pass (search, list, delete, limits, unstorable data, close).
 * Each `factory` call must return a fresh, empty collection that uses `embedding`, isolated from every other call's:
 * give each one a distinct collection name (records, cursors and counts must not cross). Each test closes its store.
 * `searchBM25` and `searchNative` results are not covered, as their engines differ by backend; only their input
 * validation and `Disposed` after close are.
 */
export function vectorStoreConformance(
  name: string,
  factory: (options: { embedding: EmbeddingModel }) => Promise<VectorStore>,
  options: VectorStoreConformanceOptions = {},
): void {
  const { maxDimensions } = options;
  if (maxDimensions !== undefined && (!Number.isSafeInteger(maxDimensions) || maxDimensions < 1))
    throw new BeavoryRagError(ERROR_CODE.INVALID_CONFIGURATION, "maxDimensions must be a positive safe integer");
  const settle = async (store: VectorStore) => { await options.settle?.(store); };
  const withStore = (test: (store: VectorStore, embedding: MockEmbedding) => Promise<void>, dimensions = DIMENSIONS) =>
    async () => {
      const embedding = new MockEmbedding({ dimensions });
      const store = await factory({ embedding });
      try { await test(store, embedding); } finally { await store.close(); }
    };
  const insertMany = async (store: VectorStore, count: number, metadata: (index: number) => Content["metadata"] = () => ({})) => {
    const ids = await store.insert(Array.from({ length: count }, (_, index) => content(`record ${index} about topic ${index % 7}`, metadata(index))));
    await settle(store);
    return ids;
  };

  describe(name, options.settle === undefined ? {} : { timeout: SETTLE_TEST_TIMEOUT_MS }, () => {
    it("insert returns one id per content in order, and get returns the content and its vector", withStore(async (store, embedding) => {
      const contents = [content("alpha", { n: 1 }), { ...content("beta"), source: { uri: "doc://b", page: 2 } }];
      const ids = await store.insert(contents);
      expect(ids).toHaveLength(2);
      expect(new Set(ids).size).toBe(2);
      for (const [index, id] of ids.entries()) {
        const record = await store.get(id);
        expect(record).toMatchObject({ id, content: contents[index] });
        expect(record!.vector).toHaveLength(DIMENSIONS);
        expect(record!.vector.every(Number.isFinite)).toBe(true);
      }
      expect(await store.get("missing-" + ids[0])).toBeNull();
      expect((await store.info()).model).toEqual(embedding.ref);
      expect((await store.info()).dimensions).toBe(DIMENSIONS);
    }));

    it("get, list and delete see records as soon as insert resolves", withStore(async store => {
      const ids = await store.insert([content("one"), content("two")]);
      expect((await store.get(ids[0]!))?.content.text).toBe("one");
      expect((await store.list()).items.map(record => record.id)).toEqual(ids);
      expect(await store.delete({ ids: [ids[0]!] })).toBe(1);
      expect((await store.list()).items.map(record => record.id)).toEqual([ids[1]]);
    }));

    it("a query equal to a document's text ranks that document first", withStore(async store => {
      const ids = await insertMany(store, 10);
      const results = await store.search("record 3 about topic 3");
      expect(results[0]!.id).toBe(ids[3]);
      expect(results[0]!.score).toBeGreaterThanOrEqual(0.99);
      expect(results[0]).not.toHaveProperty("vector");
    }));

    it("returns topK results, or every match when fewer, and 5 by default", withStore(async store => {
      await insertMany(store, 60, index => ({ big: index < 55, even: index % 2 === 0 }));
      await settle(store);
      expect(await store.search("record about topic", { topK: 50 })).toHaveLength(50);
      await settle(store);
      expect(await store.search("record about topic", { topK: 50, filter: { metadata: { even: true } } })).toHaveLength(30);
      await settle(store);
      expect(await store.search("record about topic", { topK: 50, filter: { metadata: { big: true } } })).toHaveLength(50);
      await settle(store);
      expect(await store.search("record about topic")).toHaveLength(5);
    }));

    it("rejects topK outside 1-1000 and a scoreThreshold outside -1..1 as InvalidConfiguration", withStore(async store => {
      await insertMany(store, 2);
      for (const topK of [0, 1.5, MAX_TOP_K + 1])
        await expect(store.search("record", { topK })).rejects.toEqual(code(ERROR_CODE.INVALID_CONFIGURATION));
      await expect(store.search("record", { scoreThreshold: 2 })).rejects.toEqual(code(ERROR_CODE.INVALID_CONFIGURATION));
    }));

    it("scoreThreshold is inclusive", withStore(async store => {
      await insertMany(store, 5);
      const [best] = await store.search("record 2 about topic 2", { topK: 1 });
      await settle(store);
      const kept = await store.search("record 2 about topic 2", { scoreThreshold: best!.score });
      expect(kept.map(result => result.id)).toContain(best!.id);
      expect(kept.every(result => result.score >= best!.score)).toBe(true);
    }));

    it("list pages every record once in insertion order", withStore(async store => {
      const ids = await store.insert(Array.from({ length: 5 }, (_, index) => content("page " + index)));
      const seen: string[] = [];
      let cursor: string | undefined;
      do {
        const page = await store.list({ limit: 2, ...(cursor === undefined ? {} : { cursor }) });
        expect(page.items.length).toBeLessThanOrEqual(2);
        seen.push(...page.items.map(record => record.id));
        cursor = page.nextCursor ?? undefined;
      } while (cursor !== undefined);
      expect(seen).toEqual(ids);
      for (const limit of [0, MAX_LIST_LIMIT + 1])
        await expect(store.list({ limit })).rejects.toEqual(code(ERROR_CODE.INVALID_CONFIGURATION));
    }));

    it("rejects a garbled cursor or one from another collection as InvalidData", withStore(async store => {
      await store.insert([content("a"), content("b")]);
      const other = await factory({ embedding: new MockEmbedding({ dimensions: DIMENSIONS }) });
      try {
        await other.insert([content("c"), content("d")]);
        const foreign = (await other.list({ limit: 1 })).nextCursor!;
        expect(foreign).toEqual(expect.any(String));
        await expect(store.list({ cursor: foreign })).rejects.toEqual(code(ERROR_CODE.INVALID_DATA));
      } finally { await other.close(); }
      await expect(store.list({ cursor: "not a cursor" })).rejects.toEqual(code(ERROR_CODE.INVALID_DATA));
    }));

    it.each(["a\u0000b", "a\ud800b"])("finds nothing under the id %j", (id) => withStore(async store => {
      await insertMany(store, 2);
      expect(await store.get(id)).toBeNull();
      expect(await store.delete({ ids: [id] })).toBe(0);
    })());

    it("delete by ids or by filter returns counts and removes records from get, list and search", withStore(async store => {
      const ids = await insertMany(store, 6, index => ({ group: index < 3 ? "a" : "b" }));
      expect(await store.delete({ ids: [ids[0]!, "missing"] })).toBe(1);
      expect(await store.delete({ filter: { metadata: { group: "b" } } })).toBe(3);
      expect(await store.get(ids[0]!)).toBeNull();
      expect(await store.get(ids[3]!)).toBeNull();
      expect((await store.list()).items.map(record => record.id)).toEqual([ids[1], ids[2]]);
      await settle(store);
      const found = (await store.search("record about topic", { topK: 10 })).map(result => result.id);
      expect(found.sort()).toEqual([ids[1]!, ids[2]!].sort());
    }));

    it.skipIf(maxDimensions === undefined)("rejects vectors longer than maxDimensions as InvalidData and stores nothing", withStore(async store => {
      await expect(store.insert([content("wide")])).rejects.toEqual(code(ERROR_CODE.INVALID_DATA));
      expect((await store.list()).items).toEqual([]);
    }, (maxDimensions ?? 0) + 1));

    it("rejects U+0000, lone surrogates and oversized filter values as InvalidData before embedding and stores nothing", withStore(async (store, embedding) => {
      const embedDocuments = vi.spyOn(embedding, "embedDocuments");
      const embedQuery = vi.spyOn(embedding, "embedQuery");
      for (const [bad, target, issue] of [
        [content("a\u0000b"), TARGET.INPUT, UNSTORABLE_ISSUE],
        [content("ok", { ["key\uD800"]: 1 }), TARGET.METADATA, UNSTORABLE_ISSUE],
        [{ ...content("ok"), source: { uri: "doc\uDC00" } }, TARGET.INPUT, UNSTORABLE_ISSUE],
        [content("ok", { note: OVERSIZED_TOKEN_TEXT }), TARGET.METADATA, FILTER_TOKEN_ISSUE],
      ] as const)
        await expect(store.insert([content("good"), bad])).rejects.toEqual(invalidData(target, issue, { index: 1 }));
      await settle(store);
      const unstorableQuery = invalidData(TARGET.INPUT, UNSTORABLE_ISSUE);
      await expect(store.search("a\u0000b")).rejects.toEqual(unstorableQuery);
      await expect(store.searchBM25("a\u0000b")).rejects.toEqual(unstorableQuery);
      expect(embedDocuments).not.toHaveBeenCalled();
      expect(embedQuery).not.toHaveBeenCalled();
      expect(await listAll(store)).toEqual([]);
    }));

    it("close is idempotent, then every method rejects Disposed", withStore(async store => {
      const [id] = await store.insert([content("closed")]);
      await store.close();
      await store.close();
      for (const call of [
        () => store.insert([content("again")]), () => store.info(), () => store.get(id!), () => store.list(),
        () => store.search("closed"), () => store.searchBM25("closed"), () => store.delete({ ids: [id!] }),
      ])
        await expect(call()).rejects.toEqual(code(ERROR_CODE.DISPOSED));
    }));
  });
}
