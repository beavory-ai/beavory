import type { Db } from "mongodb";
import { expect, it } from "vitest";
import { z } from "zod";
import { MongoDBVectorStore, type MongoDBVectorStoreOptions } from "@beavory/mongodb/vector";
import type { Content, EmbeddingModel, SearchResult, VectorStore } from "@beavory/rag";
import * as storage from "../src/index.js";

it("exports MongoDB vector storage separately from state storage", () => {
  expect(typeof MongoDBVectorStore).toBe("function");
  expect("MongoDBVectorStore" in storage).toBe(false);
  if (false) {
    const options: MongoDBVectorStoreOptions = { database: {} as Db, embedding: {} as EmbeddingModel };
    const store = new MongoDBVectorStore(options);
    const contract: VectorStore = store;
    const ids: Promise<string[]> = store.insert([{} as Content]);
    const results: Promise<SearchResult[]> = store.searchText("manual", { topK: 5, filter: { metadata: { project: "handbook" } } });
    const native = store.searchNative("manual", { filter: { source: { page: 1 } } });
    const typed = new MongoDBVectorStore({ ...options, metadataSchema: z.object({ team: z.string(), year: z.string().transform(Number) }) });
    const typedContract: VectorStore<{ team: string; year: number }, { team: string; year: string }> = typed;
    typed.insert([{ text: "a", format: "text", metadata: { team: "core", year: "2026" } }]);
    // @ts-expect-error insert takes the schema input
    typed.insert([{ text: "a", format: "text", metadata: { team: "core", year: 2026 } }]);
    const year: Promise<number | undefined> = typed.get("id").then(record => record?.content.metadata.year);
    typed.list({ filter: { metadata: { year: 2026 } } });
    // @ts-expect-error filters match the stored schema output
    typed.list({ filter: { metadata: { year: "2026" } } });
    // @ts-expect-error metadata must be JSON
    new MongoDBVectorStore({ ...options, metadataSchema: z.object({ when: z.date() }) });
    // @ts-expect-error metadataSchema describes an object
    new MongoDBVectorStore({ ...options, metadataSchema: z.string() });
    void [typedContract, year];
    // @ts-expect-error dimensions come from embedding output
    new MongoDBVectorStore({ ...options, dimensions: 2 });
    // @ts-expect-error index details belong to the adapter
    new MongoDBVectorStore({ ...options, filterFields: ["metadata.project"] });
    // @ts-expect-error no cosine threshold for native relevance
    store.searchNative("manual", { scoreThreshold: 0.5 });
    // @ts-expect-error query is required and positional
    store.searchText({ query: "manual" });
    // @ts-expect-error vector search embeds the question internally
    store.search([1, 0]);
    void [contract, ids, results, native];
  }
});
