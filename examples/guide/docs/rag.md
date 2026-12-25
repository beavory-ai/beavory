---
title: RAG
description: Read documents, split them into chunks, embed and store them, search by meaning or keyword, rerank, and give the results to an Agent with @beavory/rag.
---

# RAG

Retrieval-augmented generation (RAG) means finding the passages of your own documents that match a question and giving them to the model, so it answers from them instead of from memory. Beavory splits the work into small parts you wire together: `@beavory/rag` reads documents and splits them into chunks; an embedding model turns text into vectors (lists of numbers whose distance reflects meaning); a vector store saves the chunks with their vectors and finds the closest ones for a question.

Nothing is sent to a model automatically. You decide how the passages reach an Agent, usually through a [tool](tools.md) the model calls or a plugin hook. None of it needs a Controller or Session.

## Quickstart

Install the packages:

```sh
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

Each run inserts the chunks again, so a second run finds every passage twice. In a real app you ingest once, or [replace a document's chunks](#update-and-delete-chunks) when it changes, and search many times.

## When to use RAG

Use RAG when answers depend on your own documents and the documents are too large, or change too often, to put in every prompt.

| Your material | Use |
| --- | --- |
| A few paragraphs that apply to every request | Put it in the Agent's `instructions` |
| Handbooks, product docs, tickets, contracts: more than fits in a prompt | RAG: search for the passages that match each question |
| Exact identifiers such as error codes, SKUs or names | [Keyword search](#keyword-search) on the same store, alone or next to vector search |
| Live data from a system, such as an order's status | A [tool](tools.md) that queries that system directly |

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

`EmbeddingModel`, `VectorStore` and `Reranker` are interfaces exported by `@beavory/rag`. Write your code against them, and you can switch databases, embedding providers or rerankers without changing it. Beavory provides `OpenAIEmbedding` and `OpenAIReranker` for OpenAI-compatible endpoints and a vector store for each of libSQL, PostgreSQL and MongoDB. For anything else, implement the interface yourself: see [Use your own embedding model](#use-your-own-embedding-model) and [Write your own reranker](#write-your-own-reranker).

## Read documents

`DocumentReader` loads one source and extracts its text. `load()` starts the read and returns a task at once; `result()` waits for it and returns an array of `Content`, even for one document.

```ts
import { DocumentReader } from "@beavory/rag";

const reader = new DocumentReader();

const manual = await reader.load({ source: { path: "./manual.pdf" } }, { metadata: { product: "router" } }).result();
const page = await reader.load({ source: { url: "https://example.com/handbook.md" } }).result();
const upload = await reader
  .load({ source: { data: new TextEncoder().encode("plain text"), mimeType: "text/plain" } })
  .result();
```

### Output structure

```ts
// manual → one item per PDF page
// [
//   { text: "Reset the router by …", format: "text",
//     source: { uri: "file:///home/app/manual.pdf", page: 1 }, metadata: { product: "router" } },
//   { text: "…", format: "text", source: { uri: "file:///home/app/manual.pdf", page: 2 }, metadata: { product: "router" } }
// ]
//
// inline text → [{ text: "…", format: "markdown", metadata: { project: "handbook" } }]   no source
```

### Key points

- **Sources.** Give exactly one of `path`, `url`, `text` or `data`. A path gets its format from the file extension, a URL from its `Content-Type` (or its extension when the type is missing or `application/octet-stream`). Byte input needs a `mimeType`, and inline text defaults to `text/plain`.
- **Formats.** It reads plain text, Markdown, HTML, JSON, CSV, PDF, DOCX and XLSX. HTML and CSV come back as Markdown (`format: "markdown"`). A PDF gives one item per page and an XLSX one per sheet. Another type rejects with `UnsupportedFormat`.
- **No OCR.** A PDF with no text layer, such as a scan, rejects with `ExtractionUnavailable`.
- **Metadata** you pass in the second argument is copied onto every item, and from there onto every chunk. Put what you will filter searches by here: a project, a language, a document ID. Its type is inferred from the value: with `{ metadata: { product: "router" } }`, `result()` returns `Content<{ product: string }>[]`, so `manual[0].metadata.product` is a `string`.
- **Size.** Pass `{ maxBytes }` to reject larger sources with `SourceTooLarge`. Without it, URL responses are capped at 100 MiB and other sources are not capped.
- **Cancel.** Keep the task and call `task.cancel()`; its `result()` rejects with `Cancelled`.
- **HTTP errors.** A URL that answers with an error status rejects with `SourceReadFailed`, with the status in `details`. File system and network errors are thrown unchanged.

## Split into chunks

Embeddings work best on passages about one thing, and a model's context is limited, so split each document into chunks before you store it:

```ts
import { DocumentSplitter, type Content } from "@beavory/rag";

const contents: Content[] = [
  {
    text: "# Setup\n\nRun `pnpm dev` to start the app on port 3000.\n\n# Deploy\n\nPush to main. The pipeline deploys after tests pass.",
    format: "markdown",
    metadata: { project: "handbook" },
  },
];

const chunks = new DocumentSplitter({ strategy: "markdown", maxSize: 80 }).chunk(contents);
```

### Output structure

```ts
// chunks →
// [
//   { text: "# Setup\n\nRun `pnpm dev` to start the app on port 3000.\n\n", format: "markdown",
//     metadata: { project: "handbook" }, position: { contentIndex: 0, start: 0, end: 56 } },
//   { text: "# Deploy\n\nPush to main. The pipeline deploys after tests pass.", format: "markdown",
//     metadata: { project: "handbook" }, position: { contentIndex: 0, start: 56, end: 120 } }
// ]
```

Each chunk is a `Content` with a `position`: `contents[contentIndex].text.slice(start, end)` is its text. It keeps the original text, whitespace included, and copies the source and metadata of the item it came from. Chunks have no ID; the store gives each one an ID when you insert it.

### Choose a strategy

| Strategy | Cuts at | Use it for |
| --- | --- | --- |
| `markdown` | Headings, lists, code blocks and tables, then smaller pieces for blocks that are too long | Markdown, and HTML and CSV, which the reader turns into Markdown |
| `recursive` | Paragraphs, then lines, then words, then characters | Plain text with paragraphs, DOCX, PDF pages |
| `sentence` | Whole sentences, packed up to `maxSize` | Prose where a cut mid-sentence loses meaning |
| `character` | Fixed windows | Text with no structure, such as logs |

- `maxSize` is required. It counts characters (Unicode code points) by default. To count tokens, set `unit: "tokens"` and pass `tokenizer: { count: (text) => … }` that uses the tokenizer of the model the chunks go to, usually the embedding model.
- `overlap` repeats up to that much text from the end of the previous chunk, so a sentence cut at a boundary still appears whole somewhere. It defaults to `0`, must be less than `maxSize`, and may be smaller to keep a boundary.
- Headings are not repeated in later chunks. A chunk from the middle of a long section does not say which section it is from, so put the document title or section in metadata if the model needs it.
- `chunk()` is synchronous and makes no model calls. Invalid options throw `BeavoryRagError`.

## Store chunks

A vector store embeds chunks when you insert them and saves each one with its vector. `LibsqlVectorStore` keeps them in a libSQL (SQLite) file you open:

```ts
import { LibsqlVectorStore } from "@beavory/libsql/vector";
import { OpenAIEmbedding } from "@beavory/openai";
import Database from "libsql";

const embedding = new OpenAIEmbedding({ apiKey: process.env.OPENAI_API_KEY, model: "text-embedding-3-small" });
const database = new Database("./vectors.db");
const store = new LibsqlVectorStore({ database, collection: "handbook", embedding });

const ids = await store.insert(chunks); // one new record ID per chunk, in order
console.log(await store.info());
// { collection: "handbook", model: { providerId: "openai", modelId: "text-embedding-3-small" }, dimensions: 1536 }
```

- **One request, one transaction.** `insert()` calls the embedding model once for the whole list, then saves every chunk in one atomic write. If the model call or the write fails, nothing is saved. An empty list makes no model call.
- **IDs.** It returns the new record IDs in input order. You do not need to keep them: `list()` and `get()` find records again after a restart.
- **No updates.** Inserting the same chunk again adds a second record. See [Update and delete chunks](#update-and-delete-chunks).
- **Collections.** `collection` (default `"default"`) separates sets of chunks in one database. Search only looks in the store's own collection.
- **The model is fixed per collection.** The first time a collection is used, it saves the embedding model's `ref`, and the first insert fixes the vector length. Using the collection later with another model fails on the first call with `InvalidConfiguration` ("Existing collection has a different embedding model"), so you never compare vectors from two models. To change models, use a new collection and insert again.
- **You own the connection.** `store.close()` does not close the database. Close it yourself after the store. Calling `close()` again does nothing; any other call on a closed store fails with `Disposed`.

### Type and validate metadata

Pass a zod schema as `metadataSchema` to type a store's metadata and check it on every insert:

```ts
import { LibsqlVectorStore } from "@beavory/libsql/vector";
import { OpenAIEmbedding } from "@beavory/openai";
import Database from "libsql";
import { z } from "zod";

const embedding = new OpenAIEmbedding({ apiKey: process.env.OPENAI_API_KEY, model: "text-embedding-3-small" });
const handbook = new LibsqlVectorStore({
  database: new Database("./vectors.db"),
  collection: "typed-handbook",
  embedding,
  metadataSchema: z.object({ project: z.string(), year: z.string().transform(Number) }),
});

await handbook.insert([{ text: "Run pnpm dev.", format: "text", metadata: { project: "handbook", year: "2026" } }]);
const page = await handbook.list({ filter: { metadata: { year: 2026 } } });
const year: number = page.items[0]!.content.metadata.year;
```

- **Types.** The store's metadata type is the schema's output, and `insert()` takes the schema's input. Here `insert()` takes `year` as a string and every read returns a number. Filters accept the output's scalar keys with their value types. Without `metadataSchema` both types are `JsonObject`.
- **Checked before anything is saved.** `insert()` parses each content's metadata before it calls the embedding model. If one fails, nothing is saved and it throws `InvalidData` with `details: { target: "metadata", index, issues }`. `index` is the content's position in the list, and `issues` lists paths and expectations without the values, such as `["year: expected string"]`.
- **The output is stored.** The store saves what the schema returns, so `get()`, `list()` and search return it and filters match it. Records already in the collection are not checked again.
- **Metadata types must be JSON objects.** Write your own metadata type as a `type` alias or infer it from a zod schema with `z.output`. An `interface` does not compile as `VectorStore<Metadata>`, because an interface has no index signature and so is not a `JsonObject`.

### Update and delete chunks

Records are never updated in place. To replace a document's chunks, delete them by a metadata value you set when you read it, then insert the new ones:

```ts
import type { Chunk, VectorStore } from "@beavory/rag";

export async function replaceDocument(store: VectorStore, documentId: string, chunks: Chunk[]): Promise<void> {
  await store.delete({ filter: { metadata: { documentId } } });
  await store.insert(chunks);
}
```

`delete()` takes `{ ids }` or `{ filter }` and returns how many records it removed. The delete and the insert are two operations: a search between them does not find the document. `get(id)` returns one record or `null`.

### List records

`list()` returns one page of records with their vectors, oldest first, as `{ items, nextCursor }`. Pass `nextCursor` back as `cursor` to get the next page; it is `null` on the last page:

```ts
import type { VectorRecord, VectorStore } from "@beavory/rag";

const PAGE_SIZE = 100;

export async function listProject(store: VectorStore, project: string): Promise<VectorRecord[]> {
  const records: VectorRecord[] = [];
  let cursor: string | undefined;
  do {
    const page = await store.list({ filter: { metadata: { project } }, limit: PAGE_SIZE, cursor });
    records.push(...page.items);
    cursor = page.nextCursor ?? undefined;
  } while (cursor);
  return records;
}
```

The cursor is an opaque string: keep it as you got it, and use it only with the store and filter that returned it.

- **Page size.** The built-in stores return 50 records per page by default and at most 200. A `limit` outside 1 to 200 fails with `InvalidConfiguration`.
- **Stable under writes.** A cursor marks the last record it returned, not a position. Records inserted or deleted between pages do not make a later page skip or repeat a record, and new records appear on later pages.
- **Bad cursors.** A cursor that is not a `nextCursor` from the same collection fails with `InvalidData`.

## Search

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

Vector search finds passages with the same meaning in other words, but it can miss exact terms such as `E1042`. `searchText()` ranks chunks by the words they contain, with the BM25 algorithm, and makes no model call:

```ts
const matches = await store.searchText("E1042 refund", { topK: 5 });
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
    store.searchText(query, { topK: CANDIDATES }),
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

## Give the results to an Agent

### With a tool

Wrap the search in a tool. The model decides when to search and what to search for, and can search again with other words if the first results do not help:

```ts
import { Agent } from "@beavory/core";
import { defineTool } from "@beavory/core/tool";
import { OpenAIChat } from "@beavory/openai";
import { z } from "zod";

const PASSAGES_PER_SEARCH = 5;

const searchHandbook = defineTool({
  name: "search_handbook",
  description: "Search the team handbook. Returns the most relevant passages with their source.",
  inputSchema: z.object({ query: z.string().describe("What to look for, in your own words") }),
  execute: async ({ query }) => {
    const results = await store.search(query, { topK: PASSAGES_PER_SEARCH });
    return results.map((result) => ({
      text: result.content.text,
      source: result.content.source?.uri ?? null,
      page: result.content.source?.page ?? null,
    }));
  },
});

const agent = new Agent({
  id: "handbook-assistant",
  model: new OpenAIChat({ apiKey: process.env.OPENAI_API_KEY!, model: process.env.OPENAI_MODEL! }),
  instructions: "Answer from the handbook. Search it before you answer, and say which source you used.",
  tools: { search_handbook: searchHandbook },
});
```

- Return only what the model needs: the text and where it came from. Scores, vectors and positions use up the model's context and do not help it answer.
- If the search throws, for example because the embedding request failed, the run goes on: the model gets `Tool failed: <message>` as the tool's result and can answer without it or try again.
- Keep the store open for as long as the Agent runs, and close it when your app shuts down.

### With a plugin hook

To add passages to every model call without waiting for the model to ask, a plugin can search in a `context.prepare` hook. The hook receives the model request and returns a changed copy. This one searches for the latest user message and adds the passages as an instruction section:

```ts
import { buildInstruction, context, type Plugin, type PluginContext } from "@beavory/core";
import type { VectorStore } from "@beavory/rag";

const PASSAGES = 3;

export class HandbookContextPlugin implements Plugin {
  readonly id = "handbook-context";

  constructor(private readonly store: VectorStore) {}

  setup(beavory: PluginContext): void {
    beavory.hook(context.prepare, async (event) => {
      const question = event.payload.messages.findLast((message) => message.role === "user");
      const query = question?.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n");
      if (!query) return event.payload;
      const results = await this.store.search(query, { topK: PASSAGES });
      return {
        ...event.payload,
        instructions: buildInstruction([
          ...event.payload.instructions.sections,
          {
            id: `${this.id}:passages`,
            order: 1000,
            content: "Handbook passages:\n\n" + results.map((result) => result.content.text).join("\n---\n"),
          },
        ]),
      };
    });
  }
}
```

The hook changes only what is sent to the model. The passages are not saved in the conversation, so each model call gets fresh ones. It runs before every model call, including the calls after a tool result, so it searches more than once per message when the Agent uses tools. Plugins need a [Controller](controller.md); see [Plugins and hooks](../plugins/plugins-and-hooks.md).

| | Tool | `context.prepare` hook |
| --- | --- | --- |
| Who decides to search | The model | Your code, before every model call |
| Query | Written by the model, can be refined | The user's latest message |
| Cost | A tool call when needed | A search, and an embedding request, per model call |
| Needs | An Agent | A Controller with the plugin |
| Good for | Assistants that answer some questions from documents | Bots that always answer from the documents |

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

## Use another database

All three stores implement `VectorStore`, so the rest of your code does not change. Each takes a connection you own, and each accepts `metadataSchema` and pages `list()` the same way.

PostgreSQL needs the pgvector extension, which an administrator installs. Keyword search also needs `pg_search`; without it only `searchText()` fails:

```ts
import pg from "pg";
import { OpenAIEmbedding } from "@beavory/openai";
import { PostgresqlVectorStore } from "@beavory/postgresql/vector";

const embedding = new OpenAIEmbedding({ apiKey: process.env.OPENAI_API_KEY, model: "text-embedding-3-small" });
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
const store = new PostgresqlVectorStore({ pool, embedding, collection: "handbook" });
```

MongoDB needs a replica set or a sharded deployment, and its vector and keyword search need a Search deployment (Atlas, or a self-managed `mongot`):

```ts
import { MongoClient } from "mongodb";
import { OpenAIEmbedding } from "@beavory/openai";
import { MongoDBVectorStore } from "@beavory/mongodb/vector";

const embedding = new OpenAIEmbedding({ apiKey: process.env.OPENAI_API_KEY, model: "text-embedding-3-small" });
const client = await new MongoClient(process.env.MONGODB_URL!).connect();
const store = new MongoDBVectorStore({ database: client.db("app"), embedding, collection: "handbook" });
```

| Store | Choose it when | Extra |
| --- | --- | --- |
| `LibsqlVectorStore` | One process, a local file, development | Keyword search with SQLite FTS5, built in |
| `PostgresqlVectorStore` | You already run PostgreSQL | `searchNative()`: keyword search with PostgreSQL's own `ts_rank`, no extension. Vector indexes hold up to 2000 dimensions. |
| `MongoDBVectorStore` | You already run MongoDB with Search | `searchNative()`: keyword search with `$text`, no Search deployment. Search indexes update shortly after a write, not at once. |

Beavory never installs database extensions or services. See the [PostgreSQL](../../../plugins/database/postgresql/README.md#independent-vector-storage) and [MongoDB](../../../plugins/database/mongodb/README.md#independent-vector-storage) READMEs for indexes and limits.

### Write your own vector store

For another database, implement the `VectorStore` interface from `@beavory/rag`; the [RAG reference](../reference/rag.md#vectorstore) lists its methods and the limits every store applies. Then check it with `vectorStoreConformance` from `@beavory/rag/testing/vector-store-conformance` in a Vitest file. The suite gives your factory an embedding model, and each call must return a fresh, empty collection isolated from the others, here through a distinct collection name:

```ts
import { randomUUID } from "node:crypto";
import { vectorStoreConformance } from "@beavory/rag/testing/vector-store-conformance";
import { MyVectorStore } from "./my-vector-store.js";

vectorStoreConformance("my vector store", async ({ embedding }) => new MyVectorStore({ embedding, collection: randomUUID() }), {
  // Only if search sees new records later than list does.
  settle: async (store) => { await (store as MyVectorStore).refresh(); },
  // Only if the store has a largest vector length.
  maxDimensions: 4096,
});
```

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

`OpenAIEmbedding` implements the same interface for any endpoint that speaks the OpenAI embeddings protocol, with `dimensions`, `timeout` and `maxRetries` options; see its [README](../../../packages/openai/README.md#embeddings). To store vectors in another database, implement `VectorStore`; see the [RAG reference](../reference/rag.md#vectorstore).

## Test without a network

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

`MockReranker` scores candidates by the query words they contain. See [Testing](../reference/rag.md#testing) in the RAG reference.

## Handle errors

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

## Next steps

| Goal | Start here |
| --- | --- |
| Write the tool that searches | [Tools](tools.md) |
| Add passages with a plugin | [Plugins and hooks](../plugins/plugins-and-hooks.md) |
| Keep conversations in the same database | [Storage](../integrations/storage.md) |
| Run ingestion as steps you can resume | [Graphs](graph.md) |
| Configure the OpenAI embedding and reranker | [`@beavory/openai` README](../../../packages/openai/README.md#embeddings) |

For every option, format, default and error, see the [RAG reference](../reference/rag.md).
