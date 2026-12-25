---
title: Search
description: "Find passages by meaning, by keyword or both, and rerank them."
---
# Search

Search by meaning finds passages that say the same thing in other words. Keyword search finds exact names and codes.

## Search by meaning

`search()` embeds the question with the collection's model and returns the nearest chunks:

```ts
const results = await store.search("How do I run the app locally?", {
  topK: 5,
  scoreThreshold: 0.3,
  filter: { metadata: { project: "handbook" } },
});
```

### Output structure

```ts
// results → (scores are examples; real scores depend on your embedding model and documents)
// [
//   { id: "24e99ae3-…", createdAt: "2026-12-18T08:53:07.225Z", score: 0.63,
//     content: { text: "# Setup\n\nRun `pnpm dev` to start the app on port 3000.\n\n", format: "markdown",
//                metadata: { project: "handbook" }, position: { contentIndex: 0, start: 0, end: 56 } } }
// ]
```

- **`topK`** is the most results to return, 5 by default and at most 1000. You get `topK` results, or every match when there are fewer. An empty collection returns `[]` without calling the model.
- **`scoreThreshold`** drops results below that cosine similarity, from -1 to 1. Pick it by looking at the scores your embedding model gives for good and bad matches; there is no universal value.
- **`filter`** keeps only records whose `source` (`uri`, `page`) and top-level `metadata` values match exactly. Every condition must match, and the filter applies before `topK`, so you still get up to `topK` matching results. libSQL searches its vector index without a filter, and compares every matching record with one, which is slower on large collections.
- Results carry the chunk's `content` but not its vector.

### Keyword search

Vector search finds passages with the same meaning in other words, but it can miss exact terms such as `E1042`. `searchBM25()` ranks chunks by the words they contain, with the BM25 algorithm, and makes no model call:

```ts
const matches = await store.searchBM25("E1042 refund", { topK: 5 });
// → [{ id: "…", createdAt: "…", content: { text: "Error E1042 means the refund failed.", … }, score: 0.88 }]
```

- Words in the query are matched as whole, case-insensitive words, any of them (OR). There is no stemming: `refund` does not match `Refunds`.
- The score is a BM25 relevance: larger is better, but it is on another scale than cosine similarity, so there is no `scoreThreshold`.
- `topK` and `filter` work as in `search()`.

To use both kinds of search, merge the two lists by rank, not by score. Reciprocal rank fusion gives each result a score from its position in each list:

```ts
import type { Chunk, Content, VectorStore } from "@beavory/rag";

const RRF_K = 60;
const CANDIDATES = 20;

export async function hybridSearch(store: VectorStore, query: string, topK = 5) {
  const lists = await Promise.all([
    store.search(query, { topK: CANDIDATES }),
    store.searchBM25(query, { topK: CANDIDATES }),
  ]);
  const fused = new Map<string, { content: Content | Chunk; score: number }>();
  for (const list of lists)
    list.forEach((result, rank) => {
      const entry = fused.get(result.id) ?? { content: result.content, score: 0 };
      entry.score += 1 / (RRF_K + rank + 1);
      fused.set(result.id, entry);
    });
  return [...fused.values()].sort((a, b) => b.score - a.score).slice(0, topK);
}
```

## Rerank results

Vector search is fast but rough. A reranker looks at the best results again and puts the right ones first.

A reranker reads the question and each passage together, which ranks better than comparing vectors but is too slow to run over a whole collection. Fetch more candidates than you need, then keep the best:

```ts
import { OpenAIReranker } from "@beavory/openai";

const CANDIDATES = 20;
const KEEP = 5;

const reranker = new OpenAIReranker({
  endpoint: "https://openrouter.ai/api/v1/rerank",
  apiKey: process.env.OPENROUTER_API_KEY!,
  model: "cohere/rerank-4-pro",
});

const question = "How do I run the app locally?";
const candidates = await store.search(question, { topK: CANDIDATES });
const ranked = await reranker.rerank(question, candidates, { topK: KEEP });
// ranked → [{ document: { id, createdAt, content, score }, score: 0.91 }, …]   best first
```

- Each result has the original candidate as `document` and the reranker's own `score`. The vector score stays inside `document`.
- Candidates can be search results, chunks, `{ text }` objects or strings; only the text is sent.
- `topK` defaults to 5. `scoreThreshold` drops results below a score on the provider's scale. Pass `signal` to cancel the request; an aborted signal rejects with its reason.
- The endpoint must accept `{ model, query, documents, top_n }` and answer `{ results: [{ index, relevance_score }] }`, as Cohere and OpenRouter do. An error status rejects with `RerankFailed`.

### Write your own reranker

`OpenAIReranker` implements the `Reranker` interface from `@beavory/rag`. To use a reranker with another protocol, such as a local cross-encoder, implement the interface. No base class is needed:

```ts
import type { RerankDocument, RerankOptions, RerankResult, Reranker } from "@beavory/rag";

const RERANK_URL = "http://localhost:8080/rerank";
const DEFAULT_TOP_K = 5;

const textOf = (document: RerankDocument) =>
  typeof document === "string" ? document : "text" in document ? document.text : document.content.text;

export class LocalReranker implements Reranker {
  async rerank<T extends RerankDocument>(query: string, documents: readonly T[], options: RerankOptions = {}): Promise<RerankResult<T>[]> {
    const { topK = DEFAULT_TOP_K, scoreThreshold, signal } = options;
    const response = await fetch(RERANK_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ query, texts: documents.map(textOf) }),
      signal,
    });
    if (!response.ok) throw new Error(`Rerank request failed: HTTP ${response.status}`);
    const scores = (await response.json()) as number[];
    return documents
      .map((document, index) => ({ document, score: scores[index]! }))
      .filter((result) => scoreThreshold === undefined || result.score >= scoreThreshold)
      .sort((a, b) => b.score - a.score)
      .slice(0, topK);
  }
}
```

- Return the original candidates as `document`, best first, at most `topK` of them.
- Pass `signal` to your requests, so a cancelled run stops the call.
