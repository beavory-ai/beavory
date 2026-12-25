import type { Pool } from "pg";
import { expect, it } from "vitest";
import { z } from "zod";
import { PostgresqlVectorStore, type PostgresqlVectorStoreOptions } from "@beavory/postgresql/vector";
import type { Content, EmbeddingModel, SearchResult, VectorStore } from "@beavory/rag";
import * as storage from "../src/index.js";

it("exports the vector adapter separately from state storage", () => {
  expect(typeof PostgresqlVectorStore).toBe("function");
  expect("PostgresqlVectorStore" in storage).toBe(false);
  if (false) {
    const options: PostgresqlVectorStoreOptions = { pool: {} as Pool, embedding: {} as EmbeddingModel };
    const store = new PostgresqlVectorStore(options);
    const contract: VectorStore = store;
    const bm25: Promise<SearchResult[]> = store.searchText("manual", { topK: 5, filter: { metadata: { project: "handbook" } } });
    const native = store.searchNative("manual", { topK: 5, filter: { source: { page: 1 } } });
    const ids: Promise<string[]> = store.insert([{} as Content]);
    // @ts-expect-error native search does not accept cosine score thresholds
    store.searchNative("manual", { scoreThreshold: 0.5 });
    // @ts-expect-error query is a required positional argument
    store.searchText({ query: "manual" });
    const typed = new PostgresqlVectorStore({ ...options, metadataSchema: z.object({ team: z.string(), year: z.string().transform(Number) }) });
    const typedContract: VectorStore<{ team: string; year: number }, { team: string; year: string }> = typed;
    typed.insert([{ text: "a", format: "text", metadata: { team: "core", year: "2026" } }]);
    // @ts-expect-error insert takes the schema input
    typed.insert([{ text: "a", format: "text", metadata: { team: "core", year: 2026 } }]);
    const year: Promise<number | undefined> = typed.get("id").then(record => record?.content.metadata.year);
    typed.list({ filter: { metadata: { year: 2026 } } });
    // @ts-expect-error filters match the stored schema output
    typed.list({ filter: { metadata: { year: "2026" } } });
    // @ts-expect-error metadata must be JSON
    new PostgresqlVectorStore({ ...options, metadataSchema: z.object({ when: z.date() }) });
    // @ts-expect-error metadataSchema describes an object
    new PostgresqlVectorStore({ ...options, metadataSchema: z.string() });
    void [typedContract, year];
    // @ts-expect-error dimensions are inferred from embedding output
    new PostgresqlVectorStore({ ...options, dimensions: 2 });
    void [contract, bm25, native, ids];
  }
});
