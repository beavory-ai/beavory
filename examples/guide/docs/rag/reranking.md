---
title: Rerank results
description: "Sort the results again with a model that reads question and passage together."
---

# Rerank results

Vector search is fast but rough. A reranker looks at the best results again and puts the right ones first.

## Rerank the results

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
