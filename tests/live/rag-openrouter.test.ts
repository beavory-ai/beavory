import { setTimeout as sleep } from "node:timers/promises";
import Database from "libsql";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { LibsqlVectorStore } from "@tessar/libsql/vector";
import { OpenAIEmbedding, OpenAIReranker } from "@tessar/openai";
import type { Content } from "@tessar/rag";

const OPENROUTER_API_KEY = process.env.OPENROUTER_API_KEY;
const OPENROUTER_BASE_URL = "https://openrouter.ai/api/v1";
const OPENROUTER_RERANK_URL = "https://openrouter.ai/api/v1/rerank";
const EMBEDDING_MODEL = "nvidia/nemotron-3.5-embed-8b:free";
const RERANK_MODEL = "nvidia/nemotron-3.5-rerank-8b:free";
const HTTP_TOO_MANY_REQUESTS = 429;
const RATE_LIMIT_ATTEMPTS = 5;
// Doubles after each rate-limited attempt: 2s, 4s, 8s, 16s.
const RATE_LIMIT_BACKOFF_MS = 2_000;
const LIVE_TEST_TIMEOUT_MS = 120_000;

const metadataSchema = z.object({ topic: z.enum(["space", "cooking"]), year: z.number().int() });
const documents: Content<z.input<typeof metadataSchema>>[] = [
  { text: "Jupiter is the largest planet in the Solar System, a gas giant with a storm called the Great Red Spot.", format: "text", metadata: { topic: "space", year: 2021 } },
  { text: "A light-year is the distance light travels in one year, about 9.46 trillion kilometres.", format: "text", metadata: { topic: "space", year: 2022 } },
  { text: "The Hubble Space Telescope has photographed distant galaxies since its launch in 1990.", format: "text", metadata: { topic: "space", year: 2023 } },
  { text: "A classic Italian risotto is made by slowly stirring hot broth into toasted Arborio rice.", format: "text", metadata: { topic: "cooking", year: 2021 } },
  { text: "Sourdough bread rises thanks to a fermented starter of wild yeast and lactic acid bacteria.", format: "text", metadata: { topic: "cooking", year: 2022 } },
  { text: "Caramelizing onions over low heat for forty minutes brings out their natural sweetness.", format: "text", metadata: { topic: "cooking", year: 2023 } },
];

// Free-tier models answer 429 under load; retry only that, with a bounded backoff.
async function retryRateLimit<T>(call: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await call();
    } catch (error) {
      const { status, details } = error as { status?: unknown; details?: { status?: unknown } };
      if (attempt >= RATE_LIMIT_ATTEMPTS || (status ?? details?.status) !== HTTP_TOO_MANY_REQUESTS) throw error;
      await sleep(RATE_LIMIT_BACKOFF_MS * 2 ** (attempt - 1));
    }
  }
}

describe.skipIf(!OPENROUTER_API_KEY)("RAG through OpenRouter (live)", () => {
  // Built in beforeAll: a skipped suite still runs this callback, and the reranker rejects an empty key.
  let embedding: OpenAIEmbedding;
  let reranker: OpenAIReranker;
  let database: Database.Database;
  let store: LibsqlVectorStore<z.output<typeof metadataSchema>>;

  beforeAll(async () => {
    const apiKey = OPENROUTER_API_KEY!;
    embedding = new OpenAIEmbedding({ apiKey, baseURL: OPENROUTER_BASE_URL, model: EMBEDDING_MODEL, maxRetries: 0 });
    reranker = new OpenAIReranker({ endpoint: OPENROUTER_RERANK_URL, apiKey, model: RERANK_MODEL });
    database = new Database(":memory:");
    store = new LibsqlVectorStore({ database, embedding, metadataSchema });
    const ids = await retryRateLimit(() => store.insert(documents));
    expect(ids).toHaveLength(documents.length);
  }, LIVE_TEST_TIMEOUT_MS);
  afterAll(() => {
    store?.close();
    database?.close();
  });

  it("returns the queried topic's documents first", { timeout: LIVE_TEST_TIMEOUT_MS }, async () => {
    const results = await retryRateLimit(() => store.search("Planets, galaxies and distances in outer space", { topK: documents.length }));
    expect(results).toHaveLength(documents.length);
    expect(results.slice(0, 3).map(result => result.content.metadata?.topic)).toEqual(["space", "space", "space"]);
  });

  it("narrows the results with a metadata filter", { timeout: LIVE_TEST_TIMEOUT_MS }, async () => {
    const results = await retryRateLimit(() => store.search("Planets, galaxies and distances in outer space", {
      topK: documents.length, filter: { metadata: { topic: "cooking", year: 2022 } },
    }));
    expect(results.map(result => result.content.text)).toEqual([documents[4]!.text]);
  });

  it("reranks the most relevant document first", { timeout: LIVE_TEST_TIMEOUT_MS }, async () => {
    const candidates = await retryRateLimit(() => store.search("food", { topK: documents.length }));
    const results = await retryRateLimit(() => reranker.rerank("What makes sourdough bread rise?", candidates, { topK: 3 }));
    expect(results).toHaveLength(3);
    expect(results[0]!.document.content.text).toBe(documents[4]!.text);
    expect(results[0]!.score).toBeGreaterThanOrEqual(results[1]!.score);
  });

  it("rejects an aborted embedding or rerank request with the signal's reason", { timeout: LIVE_TEST_TIMEOUT_MS }, async () => {
    const embedController = new AbortController();
    const embedReason = new Error("embedding aborted");
    const embedded = embedding.embedQuery("outer space", { signal: embedController.signal });
    embedController.abort(embedReason);
    await expect(embedded).rejects.toBe(embedReason);

    const rerankController = new AbortController();
    const rerankReason = new Error("rerank aborted");
    const reranked = reranker.rerank("bread", documents.map(document => document.text), { signal: rerankController.signal });
    rerankController.abort(rerankReason);
    await expect(reranked).rejects.toBe(rerankReason);
  });
});
