---
title: RAG
description: Turn documents into searchable chunks with @tessar/rag, store and search them in libSQL, and let an agent search them with a tool.
---

# RAG

Retrieval-augmented generation (RAG) means: find the passages of your own documents that match a question, and give them to the model so it answers from them. `@tessar/rag` reads documents and splits them into chunks. A vector store embeds the chunks (turns each into a list of numbers that captures its meaning), saves them, and finds the closest ones for a question.

Nothing here needs an Agent, Controller or Session. You decide how the results reach a model, usually through a [tool](tools.md).

## Quickstart

Install the packages:

```sh
npm install @tessar/core @tessar/rag @tessar/openai @tessar/libsql libsql@0.5.29
```

Save this as `ingest.ts`:

```ts
import { DocumentReader, DocumentSplitter } from "@tessar/rag";
import { OpenAIEmbedding } from "@tessar/openai";
import { LibsqlVectorStore } from "@tessar/libsql/vector";
import Database from "libsql";

// 1. Read a document and split it into chunks.
const contents = await new DocumentReader()
  .load(
    { source: { text: "# Setup\n\nRun `pnpm dev` to start the app on port 3000.", mimeType: "text/markdown" } },
    { metadata: { project: "handbook" } },
  )
  .result();
const chunks = new DocumentSplitter({ strategy: "markdown", maxSize: 1000 }).chunk(contents);

// 2. Embed and store the chunks, then search them.
const embedding = new OpenAIEmbedding({
  apiKey: process.env.OPENAI_API_KEY,
  model: "text-embedding-3-small",
});
const database = new Database("./vectors.db");
const store = new LibsqlVectorStore({ database, collection: "handbook", embedding });
try {
  await store.insert(chunks);
  const results = await store.search("How do I run the app locally?", { topK: 3 });
  for (const result of results) console.log(result.score.toFixed(2), result.content.text);
} finally {
  await store.close();
  database.close();
}
```

Run it with `node --env-file=.env ingest.ts`. It prints the setup chunk with its score, a cosine similarity where higher means closer.

Each run inserts the chunks again, so a second run finds duplicates. In a real app, ingest once and search many times, or delete old records first.

## When to use it

- Use RAG when answers depend on your own documents: handbooks, product docs, tickets. It keeps the prompt small because only the matching passages go to the model.
- Use plain instructions instead when the material is short enough to fit in every prompt.
- Use keyword search (`searchBM25()`) next to vector search when exact terms matter, such as error codes or product names.

## Read documents

`DocumentReader` loads a source and extracts text. `load()` starts the read and `result()` returns an array of contents, even for one document.

```ts
const reader = new DocumentReader();
const manual = await reader.load({ source: { path: "./manual.pdf" } }).result(); // one item per page
const page = await reader.load({ source: { url: "https://example.com/handbook.md" } }).result();
const bytes = await reader
  .load({ source: { data: new TextEncoder().encode("plain text"), mimeType: "text/plain" } })
  .result();
```

- It reads text, Markdown, HTML, JSON, CSV, PDF, DOCX and XLSX. Byte input needs a `mimeType`.
- A PDF with no text layer rejects with `ExtractionUnavailable`. There is no OCR.
- Pass `{ maxBytes }` as the second argument to cap a source's size. URL responses are capped at 100 MiB by default.

Metadata you pass to `load()` is copied onto every chunk, so you can filter searches by it later.

## Split into chunks

```ts
const splitter = new DocumentSplitter({ strategy: "recursive", maxSize: 1000, overlap: 100 });
const chunks = splitter.chunk(contents);
```

`recursive` tries paragraph, line and word breaks before it cuts inside a word. Use `markdown` for Markdown and HTML, which keeps headings, lists and code blocks together, and `sentence` for prose. `maxSize` counts characters by default. To count tokens instead, set `unit: "tokens"` and pass `tokenizer: { count }` from your embedding model's tokenizer.

Each chunk keeps its source, its metadata and its position in the original text.

## Store and search

`LibsqlVectorStore` embeds chunks when you insert them and embeds the question when you search:

```ts
const results = await store.search("What does the handbook say about configuration?", {
  topK: 5,
  score_threshold: 0.7,
  filter: { metadata: { project: "handbook" } },
});

const keywordMatches = await store.searchBM25("configuration", { topK: 5 });
```

- `topK` defaults to 5. `filter` matches source and top-level metadata values, before `topK`.
- A collection remembers its embedding model. Opening it later with another model is rejected, so you never mix vectors from two models.
- Vector and keyword scores are on different scales. Do not add them; combine the two result lists yourself if you need both.
- `store.close()` does not close the database. You own the connection.

Manage records with `list()`, `get()` and `delete({ ids })` or `delete({ filter })`.

### Other databases

PostgreSQL (`PostgresqlVectorStore` from `@tessar/postgresql/vector`) needs the pgvector extension, installed by an administrator. MongoDB (`MongoDBVectorStore` from `@tessar/mongodb/vector`) needs a replica set, and a Search deployment for vector and BM25 search. Both take a connection pool or database you own and the same `embedding`. See the [PostgreSQL](../../../plugins/database/postgresql/README.md#independent-vector-storage) and [MongoDB](../../../plugins/database/mongodb/README.md#independent-vector-storage) READMEs.

## Let an agent search

Wrap the search in a tool. The model decides when to search and what to ask:

```ts
import { Agent } from "@tessar/core";
import { createTool } from "@tessar/core/tool";
import { OpenAIChat } from "@tessar/openai";
import { z } from "zod";

const searchHandbook = createTool({
  name: "search_handbook",
  description: "Search the team handbook. Returns the most relevant passages.",
  inputSchema: z.object({ query: z.string() }),
  execute: async ({ query }) => {
    const results = await store.search(query, { topK: 5 });
    return results.map(result => ({ text: result.content.text, source: result.content.source?.uri ?? null }));
  },
});

const agent = new Agent({
  id: "handbook-assistant",
  model: new OpenAIChat({ apiKey: process.env.OPENAI_API_KEY!, model: process.env.OPENAI_MODEL! }),
  instructions: "Answer from the handbook. Search it before you answer.",
  tools: { search_handbook: searchHandbook },
});
```

Keep the store open for as long as the agent runs. To add passages to every request without a tool call, a plugin can do it in a `context.prepare` hook; see [Plugins and hooks](../plugins/plugins-and-hooks.md).

## Rerank the results (optional)

A reranker reorders candidates with a model that reads the question and each passage together. Fetch more candidates than you need, then keep the best:

```ts
import { OpenAIReranker } from "@tessar/openai";

const reranker = new OpenAIReranker({
  endpoint: "https://openrouter.ai/api/v1/rerank",
  apiKey: process.env.OPENROUTER_API_KEY!,
  model: "cohere/rerank-4-pro",
});
const candidates = await store.search("How do I run locally?", { topK: 20 });
const ranked = await reranker.rerank("How do I run locally?", candidates, { topK: 5 });
console.log(ranked.map(item => item.document.content.text));
```

The endpoint must accept the common rerank request with `model`, `query`, `documents` and `top_n`.

## Next

| Goal | Start here |
| --- | --- |
| Write the tool that searches | [Tools](tools.md) |
| Keep conversations in the same libSQL database | [Storage](../integrations/storage.md) |
| Use your own embedding model or vector database | [RAG reference](../reference/rag.md#embeddingmodel) |
| Configure the OpenAI embedding and reranker | [`@tessar/openai` README](../../../packages/openai/README.md#embeddings) |

For every option, default and error, see the [RAG reference](../reference/rag.md).
