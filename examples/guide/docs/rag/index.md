---
title: RAG overview
description: "Answer questions from your own documents: a first search, and how the parts fit."
---
# RAG overview

Retrieval-augmented generation (RAG) means finding the passages of your own documents that match a question and giving them to the model, so it answers from them instead of from memory. Beavory splits the work into small parts you wire together: `@beavory/rag` reads documents and splits them into chunks; an embedding model turns text into vectors (lists of numbers whose distance reflects meaning); a vector store saves the chunks with their vectors and finds the closest ones for a question.

Nothing is sent to a model automatically. You decide how the passages reach an Agent, usually through a [tool](../agents/tools.md) the model calls or a plugin hook. None of it needs a Controller or Session.

## Quickstart

Install the packages:

```npm
npm install @beavory/core @beavory/rag @beavory/openai @beavory/libsql libsql@0.5.29
```

Save this as `ingest.ts`:

```ts
// ingest.ts
import { DocumentReader, DocumentSplitter } from "@beavory/rag";
import { OpenAIEmbedding } from "@beavory/openai";
import { LibsqlVectorStore } from "@beavory/libsql/vector";
import Database from "libsql";

const HANDBOOK = `# Setup

Run \`pnpm dev\` to start the app on port 3000.

# Deploy

Push to main. The pipeline deploys after the tests pass.

# Billing

Refunds take five working days.`;

// 1. Read the document and split it into chunks.
const contents = await new DocumentReader()
  .load({ source: { text: HANDBOOK, mimeType: "text/markdown" } }, { metadata: { project: "handbook" } })
  .result();
// A small maxSize, so each section becomes its own chunk. Real documents use larger chunks, such as 1000.
const chunks = new DocumentSplitter({ strategy: "markdown", maxSize: 100 }).chunk(contents);

// 2. Embed and store the chunks, then search them.
const embedding = new OpenAIEmbedding({
  apiKey: process.env.OPENAI_API_KEY,
  model: "text-embedding-3-small",
});
const database = new Database("./vectors.db");
const store = new LibsqlVectorStore({ database, collection: "handbook", embedding });
try {
  await store.insert(chunks);
  const results = await store.search("How do I run the app locally?", { topK: 2 });
  for (const result of results) console.log(result.score.toFixed(2), result.content.text);
} finally {
  await store.close();
  database.close();
}
```

Run it with `node --env-file=.env ingest.ts`. Here is what happens:

1. `DocumentReader` reads the Markdown text and returns one `Content`: the text, its format and the metadata you passed.
2. `DocumentSplitter` with the `markdown` strategy packs whole Markdown blocks into chunks of at most `maxSize` characters. At 100, each section is one chunk, so you get three. At 1000, the whole handbook would fit in one: the splitter only cuts where a chunk would be too long.
3. `store.insert()` sends the chunks to the embedding model in one request, then saves each chunk with its vector in `vectors.db`.
4. `store.search()` embeds the question with the same model and returns the two closest chunks, closest first.

It prints each result's score and text. The score is the cosine similarity between the question and the chunk: higher means closer in meaning, at most 1. It is not a percentage, and what counts as a good score depends on the embedding model.

Each run inserts the chunks again, so a second run finds every passage twice. In a real app you ingest once, or [replace a document's chunks](documents.md#update-and-delete-chunks) when it changes, and search many times.

## When to use RAG

Use RAG when answers depend on your own documents and the documents are too large, or change too often, to put in every prompt.

| Your material | Use |
| --- | --- |
| A few paragraphs that apply to every request | Put it in the Agent's `instructions` |
| Handbooks, product docs, tickets, contracts: more than fits in a prompt | RAG: search for the passages that match each question |
| Exact identifiers such as error codes, SKUs or names | [Keyword search](search.md#keyword-search) on the same store, alone or next to vector search |
| Live data from a system, such as an order's status | A [tool](../agents/tools.md) that queries that system directly |

RAG keeps prompts small, because only the matching passages go to the model, and it lets the model quote where an answer came from. It does not make the model read everything: a passage the search misses is a passage the model never sees.

## How the pieces fit

RAG has two halves. Ingestion runs when documents change; retrieval runs for every question.

| Stage | Beavory part | Package |
| --- | --- | --- |
| Read a file, URL or bytes into text | `DocumentReader` | `@beavory/rag` |
| Split text into chunks | `DocumentSplitter` | `@beavory/rag` |
| Turn text into vectors | An `EmbeddingModel`, such as `OpenAIEmbedding` | `@beavory/openai`, or your own |
| Save chunks with their vectors, search them | A `VectorStore`: `LibsqlVectorStore`, `PostgresqlVectorStore` or `MongoDBVectorStore` | `@beavory/libsql/vector`, `@beavory/postgresql/vector`, `@beavory/mongodb/vector` |
| Reorder candidates with a stronger model | A `Reranker`, such as `OpenAIReranker` | `@beavory/openai`, or your own |
| Give passages to the model | A tool or a `context.prepare` hook | `@beavory/core` |

`EmbeddingModel`, `VectorStore` and `Reranker` are interfaces exported by `@beavory/rag`. Write your code against them, and you can switch databases, embedding providers or rerankers without changing it. Beavory provides `OpenAIEmbedding` and `OpenAIReranker` for OpenAI-compatible endpoints and a vector store for each of libSQL, PostgreSQL and MongoDB. For anything else, implement the interface yourself: see [Use your own embedding model](documents.md#embedding-models) and [Write your own reranker](search.md#write-your-own-reranker).

## Test RAG

Tests should not depend on an embedding API. A mock model gives you the same vectors every time.

`MockEmbedding` from `@beavory/rag/testing` turns text into vectors without a network, so a test can run the real store on an in-memory database. Texts that share words get near vectors, and the same text always gets the same vector:

```ts
import { LibsqlVectorStore } from "@beavory/libsql/vector";
import { MockEmbedding } from "@beavory/rag/testing";
import Database from "libsql";

const database = new Database(":memory:");
const store = new LibsqlVectorStore({ database, embedding: new MockEmbedding() });
try {
  await store.insert([
    { text: "Reset the device by holding the power button.", format: "text", metadata: {} },
    { text: "Billing runs on the first day of the month.", format: "text", metadata: {} },
  ]);
  const [best] = await store.search("How do I reset the device?", { topK: 1 });
  console.log(best?.content.text); // "Reset the device by holding the power button."
} finally {
  await store.close();
  database.close();
}
```

`MockReranker` scores candidates by the query words they contain. See [Testing](../../reference/rag.md#testing) in the RAG reference.

## RAG errors

RAG calls files, a database and model APIs, and each can fail in its own way.

Errors that Beavory raises are `BeavoryRagError`, with a `code`:

```ts
import { DocumentReader, BeavoryRagError } from "@beavory/rag";

try {
  await new DocumentReader().load({ source: { path: "./scan.pdf" } }).result();
} catch (error) {
  if (BeavoryRagError.isInstance(error) && error.code === "ExtractionUnavailable") {
    console.error("This PDF has no text layer. Run OCR on it first.");
  } else throw error;
}
```

| Code | When |
| --- | --- |
| `InvalidConfiguration` | Invalid options, such as bytes without a `mimeType`, a malformed filter or a `limit` above 200, or a collection opened with another embedding model |
| `InvalidData` | Data failed a check, such as metadata that fails `metadataSchema`, text holding U+0000 or a cursor from another collection |
| `UnsupportedFormat` | The reader does not support the file type |
| `SourceTooLarge` | The source is larger than `maxBytes` |
| `SourceReadFailed` | A URL answered with an error status |
| `ExtractionUnavailable` | A PDF has no text to extract |
| `Cancelled` | You cancelled the read |
| `Disposed` | A vector store was used after `close()` |
| `InvalidState` | A MongoDB search index is still being built; try again later |

Errors from the file system, the network, a parser or your embedding model are thrown unchanged, so check for them with their own types.

## In this section

| Page | What it covers |
| --- | --- |
| [Add documents](documents.md) | Read files, split them into chunks, embed them and store them. |
| [Search](search.md) | Find passages by meaning, by keyword or both, and rerank them. |
| [Use with an Agent](agents.md) | Give the passages to an Agent through a tool or a plugin. |
| [Other databases](custom-stores.md) | Move to another database, or write your own vector store. |

## Next steps

| Goal | Start here |
| --- | --- |
| Write the tool that searches | [Tools](../agents/tools.md) |
| Add passages with a plugin | [Plugins and hooks](../../plugins/plugins-and-hooks/index.md) |
| Keep conversations in the same database | [Storage](../../integrations/storage.md) |
| Run ingestion as steps you can resume | [Graphs](../graph/index.md) |
| Configure the OpenAI embedding and reranker | [`@beavory/openai` README](../../../../packages/openai/README.md#embeddings) |

For every option, format, default and error, see the [RAG reference](../../reference/rag.md).
