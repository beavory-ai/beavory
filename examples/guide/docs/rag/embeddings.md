---
title: Embedding models
description: "Use your own embedding model."
---

# Embedding models

An embedding model turns text into vectors. Beavory has one for OpenAI-compatible endpoints, and any other fits behind a small interface.

## Use your own embedding model

To use another embedding API, implement `EmbeddingModel`. No base class is needed:

```ts
import type { EmbeddingModel } from "@beavory/rag";

const EMBED_URL = "http://localhost:8080/embed";

export class LocalEmbedding implements EmbeddingModel {
  readonly ref = { providerId: "local", modelId: "bge-small-en-v1.5" };

  async embedDocuments(
    input: readonly (string | { text: string })[],
    options: { signal?: AbortSignal } = {},
  ): Promise<number[][]> {
    const texts = input.map((item) => (typeof item === "string" ? item : item.text));
    const response = await fetch(EMBED_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ inputs: texts }),
      signal: options.signal,
    });
    if (!response.ok) throw new Error(`Embedding request failed: HTTP ${response.status}`);
    return (await response.json()) as number[][];
  }

  async embedQuery(input: string, options: { signal?: AbortSignal } = {}): Promise<number[]> {
    const [vector] = await this.embedDocuments([input], options);
    return vector!;
  }
}
```

- `embedDocuments()` returns one vector per input, in the same order. Every vector must have the same length and contain finite numbers that are not all zero; the store rejects anything else before it writes.
- `ref` is how a collection recognizes the model. Change `modelId` whenever the model changes, so a collection built with the old model rejects the new one instead of mixing vectors.
- Batching, retries and timeouts are yours. The store calls `embedDocuments()` once per `insert()`, so split very large inserts yourself if your API limits a request.
- Pass the `signal` option to your requests. A caller that aborts it expects the call to reject with the signal's reason. `OpenAIEmbedding` does this, and also starts no further batch after an abort.

`OpenAIEmbedding` implements the same interface for any endpoint that speaks the OpenAI embeddings protocol, with `dimensions`, `timeout` and `maxRetries` options; see its [README](../../../../packages/openai/README.md#embeddings). To store vectors in another database, implement `VectorStore`; see the [RAG reference](../../reference/rag.md#vectorstore).
