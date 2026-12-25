import { expect, it } from "vitest";
import type { Page } from "@beavory/core";
import { DocumentReader } from "../src/index.js";
import type {
  Chunk, Content, Reranker, RerankResult, SearchResult, VectorFilter, VectorRecord, VectorStore,
} from "../src/index.js";

type Metadata = { team: string; year: number; archived?: boolean; tags: string[]; owner: { id: string } };
type MetadataInput = { team: string; year?: number; tags: string[]; owner: { id: string } };

it("types store records, results and filters by the store's metadata", () => {
  expect(true).toBe(true);
  if (false) {
    const store = {} as VectorStore<Metadata, MetadataInput>;
    const page: Promise<Page<VectorRecord<Metadata>>> = store.list({ cursor: "next", limit: 10, filter: { metadata: { team: "core" } } });
    const results: Promise<SearchResult<Metadata>[]> = store.search("question", { filter: { metadata: { year: 2026, archived: false } } });
    const text: Promise<SearchResult<Metadata>[]> = store.searchBM25("question", { filter: { metadata: { team: "core" } } });
    const record: Promise<VectorRecord<Metadata> | null> = store.get("id");
    void (async () => {
      const first = (await store.list()).items[0]!;
      const team: string = first.content.metadata.team;
      const year: number = (await store.search("question"))[0]!.content.metadata.year;
      const next: string | null = (await store.list()).nextCursor;
      void team; void year; void next;
    });
    store.insert([{ text: "a", format: "text", metadata: { team: "core", tags: [], owner: { id: "1" } } }]);
    // @ts-expect-error inserted metadata must match the store's input type
    store.insert([{ text: "a", format: "text", metadata: { team: 1, tags: [], owner: { id: "1" } } }]);
    // @ts-expect-error arrays are not scalar filter keys
    store.list({ filter: { metadata: { tags: ["a"] } } });
    // @ts-expect-error objects are not scalar filter keys
    store.search("question", { filter: { metadata: { owner: { id: "1" } } } });
    // @ts-expect-error filter values keep the metadata value type
    store.searchBM25("question", { filter: { metadata: { year: "2026" } } });
    // @ts-expect-error unknown metadata keys are not filters on a typed store
    store.delete({ filter: { metadata: { missing: "x" } } });
    // @ts-expect-error list pages with a cursor, not an offset
    store.list({ offset: 10 });
    // @ts-expect-error the cursor is an opaque string
    store.list({ cursor: 10 });
    void page; void results; void text; void record;
  }
});

it("keeps untyped stores filterable by any scalar metadata key", () => {
  expect(true).toBe(true);
  if (false) {
    const store = {} as VectorStore;
    store.list({ filter: { metadata: { project: "handbook", n: 1, active: true, none: null } } });
    // @ts-expect-error metadata equality accepts JSON scalars only
    store.list({ filter: { metadata: { nested: {} } } });
    const filter: VectorFilter = { source: { page: 1 }, metadata: { project: "handbook" } };
    const page: Promise<Page<VectorRecord>> = store.list({ filter });
    void page;
  }
});

it("infers read metadata from the value it is given", () => {
  expect(true).toBe(true);
  if (false) {
    const reader = new DocumentReader();
    const typed: Promise<Content<{ team: string; year: number }>[]> = reader
      .load({ source: { text: "x" } }, { metadata: { team: "core", year: 2026 } }).result();
    void (async () => {
      const [content] = await reader.load({ source: { text: "x" } }, { metadata: { team: "core" } }).result();
      const team: string = content!.metadata.team;
      // @ts-expect-error the inferred metadata has no such key
      content!.metadata.year;
      void team;
    });
    const untyped: Promise<Content[]> = reader.load({ source: { text: "x" } }).result();
    // @ts-expect-error metadata must be JSON
    reader.load({ source: { text: "x" } }, { metadata: { at: new Date() } });
    void typed; void untyped;
  }
});

it("lets developers implement Reranker", () => {
  expect(true).toBe(true);
  if (false) {
    const reranker: Reranker = {
      async rerank(query, documents, options) {
        const scored = documents.map((document) => ({ document, score: query.length }));
        options?.signal?.throwIfAborted();
        return scored.slice(0, options?.topK ?? 5);
      },
    };
    const chunk = {} as Chunk<{ team: string }>;
    const ranked: Promise<RerankResult<Chunk<{ team: string }>>[]> = reranker.rerank("q", [chunk]);
    const results: Promise<RerankResult<SearchResult<Metadata>>[]> = reranker.rerank("q", [] as SearchResult<Metadata>[], {
      topK: 3, scoreThreshold: 0.5, signal: new AbortController().signal,
    });
    reranker.rerank("q", ["text", { text: "t" }]);
    // @ts-expect-error documents must carry text
    reranker.rerank("q", [{ id: "x" }]);
    void ranked; void results;
  }
});

it("keeps typed filters for metadata with an index signature", () => {
  expect(true).toBe(true);
  if (false) {
    const open = {} as VectorStore<{ team: string;[key: string]: string }>;
    open.list({ filter: { metadata: { team: "core" } } });
    // @ts-expect-error known keys keep their value type next to an index signature
    open.list({ filter: { metadata: { team: 1 } } });
    const store = {} as VectorStore<Metadata>;
    store.list({ filter: { metadata: { archived: true } } });
    // An explicit undefined on an optional key is a type error only under exactOptionalPropertyTypes;
    // this repository compiles with it off, so the built-in stores reject it at runtime (InvalidData).
  }
});

it("requires metadata when load is given an explicit metadata type", () => {
  expect(true).toBe(true);
  if (false) {
    const reader = new DocumentReader();
    reader.load<{ team: string }>({ source: { text: "x" } }, { metadata: { team: "core" } });
    // @ts-expect-error an explicit metadata type needs the metadata value
    reader.load<{ team: string }>({ source: { text: "x" } });
    // @ts-expect-error an explicit metadata type needs the metadata value
    reader.load<{ team: string }>({ source: { text: "x" } }, { maxBytes: 10 });
  }
});
