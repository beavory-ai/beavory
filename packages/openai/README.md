# @beavory/openai

OpenAI Responses, Chat Completions and embedding models for Beavory.
Requires Node 24.22.1 or newer and uses the official OpenAI SDK.

```sh
npm install @beavory/core @beavory/openai
```

```ts
import { Agent } from "@beavory/core";
import { OpenAIChat } from "@beavory/openai";

const model = new OpenAIChat({
  apiKey: process.env.OPENAI_API_KEY!,
  model: process.env.OPENAI_MODEL!,
});
const agent = new Agent({
  id: "assistant",
  model,
});

const result = await agent.generate("Hello");
console.log(result.text);

const stream = agent.stream("Explain briefly", {
  modelOptions: { reasoning: { effort: "low" }, max_output_tokens: 2048 },
});
for await (const event of stream) console.log(event);
```

Agent runs without Controller or public init/dispose. A string `model` override
selects another model ID using the same client; another OpenAIChat instance
can carry a different endpoint, API key and headers. Request overrides are
execution-local and replace nested objects rather than deep-merging them.

The constructor accepts official SDK client settings (`baseURL`,
`defaultHeaders`, `maxRetries`, `timeout`, etc.) and native options for its API.
`api` defaults to `"responses"`; select `"chat-completions"` for that endpoint:

```ts
const chat = new OpenAIChat({
  api: "chat-completions",
  apiKey: process.env.PROVIDER_API_KEY!,
  baseURL: process.env.PROVIDER_BASE_URL!,
  model: process.env.PROVIDER_MODEL!,
  reasoning_effort: "high",
  max_completion_tokens: 2048,
});
const chatAgent = new Agent({ id: "chat", model: chat });
await chatAgent.generate("Hello", {
  model: "another-model-on-this-connection",
  modelOptions: { reasoning_effort: "low" },
});
```

Choose fields supported by the target provider/model. Responses uses fields such
as `reasoning` and `max_output_tokens`; Chat Completions uses `reasoning_effort`
and `max_completion_tokens` (or legacy `max_tokens`). Types follow the selected
SDK protocol. `providerId` remains optional and defaults to `"openai"`, including
when using a compatible endpoint. It identifies a Controller registration, not
the HTTP protocol.

`@beavory/openai` declares `ModelOptionsMap` entry `openai` as `OpenAIModelOptions`, so a call or
`session.model.switch()` with `model: "openai/<model>"` types `modelOptions` as Responses options.
A provider registered under another `providerId` has no entry, so its string selections take `JsonObject`.

`withModel()` and model-ID overrides preserve the selected API and connection.
To change API, endpoint, credentials or headers, pass a different provider instance
as the execution's `model`. `api` never enters the request body and cannot be
changed through `modelOptions`.

Runtime-owned model/input/instructions/tools/stream fields cannot be overridden
through `modelOptions`. Background execution, provider-managed conversations and
`context_management` compaction are not supported by this loop. HTTP/SDK retries are not a mechanism
for silently restarting a stream that has already emitted output.

Unconfigured settings stay absent: Beavory does not inject temperature, reasoning,
output limits, store/include, or SDK retry/timeout defaults. The SDK applies its
own defaults. Configure `maxRetries` and `timeout` in the provider constructor
when needed. A provider failure ends the execution as `failed`: `generate()` resolves
with `status: "failed"` and an `ErrorInfo` in `result.error` (`source: "provider"`,
native `status`/`requestID` copied into `details`). A connection failure or an SDK
timeout (`APIConnectionError`, `APIConnectionTimeoutError`) reports `retryable: true`.

Ordered instruction sections are joined with `\n\n`: Responses receives one
`instructions` string; Chat Completions receives one leading system message.
Section IDs and orders are local metadata. Chat supports text, user images/files
and function tools, including fragmented parallel calls and native reasoning
continuity. Unsupported audio/deprecated function-call output is rejected. The
Agent consumes one completion choice; `n` may be omitted or set to `1`.
Responses accepts HTTP(S) URLs in file parts. Use inline PDF data for file
parts sent through Chat Completions.

Chat usage is available only when the endpoint reports it. To request streamed
usage, explicitly configure `stream_options: { include_usage: true }`. Beavory
does not add this option; absent usage remains unavailable rather than zero.

Implicit prompt caching remains the provider default. Beavory adds no cache
markers, history breakpoints or cache policy. Stable sections can precede changing
sections using `order`; native cache options pass through only when configured.
Cache hits still depend on the endpoint/model and the actual prompt prefix.

Model profiles (name, name of the service, context window, token limits, capabilities, effort levels and pricing) come
from [models.dev](https://models.dev). They are informational: the Agent never reads
them.

- `model.profile()` performs no I/O. It reads the newest data this process holds:
  the last successful download, otherwise the OpenAI data bundled with the package.
- `await model.refreshProfile()` downloads `https://models.dev/api.json` now. The
  download is shared by the whole process: concurrent calls make one request, and
  afterwards every model on every connection reads the new data. It never rejects:
  after a failed download (or an aborted `signal`) profiles keep the newest data
  held, and a failure marks them `metadata.freshness: "stale"` until a later refresh
  succeeds. `void model.refreshProfile()` runs it in the background. Nothing else
  downloads profiles.
- The endpoint is matched by base URL. The default OpenAI endpoint uses the models.dev
  `openai` entry; any other `baseURL` is compared with each models.dev provider's `api`
  URL, ignoring host case, the default port, credentials, the query and trailing
  slashes; a base URL that is not http(s) matches no provider. OpenRouter, DeepSeek
  and other listed endpoints get profiles after the first successful refresh.
- `model.models()` returns the profiles of the matched provider's models, the selected
  model first.
- A model a Controller obtains through `OpenAIPlugin`, for example after
  `session.model.switch("gpt-4.1")`, reads the same data: `session.model.info()`
  returns its `profile()` and `session.model.list()` its `models()`.
- Unlisted endpoints, such as local Ollama or vLLM servers, get an empty profile
  (`metadata.completeness: "unavailable"`), and `models()` returns only the selected
  model.

The bundled data is the models.dev `openai` entry; its MIT notice ships as
`MODELS-DEV-LICENSE`.

`OpenAIChat`, `OpenAIEmbedding` and `OpenAIPlugin` are the public runtime exports. The low-level
adapters are internal implementations. `OpenAIAPI`, `OpenAIChatOptions`,
`OpenAIModelOptions`, `OpenAIChatModelOptions`, `OpenAIPluginOptions` and `OpenAIOptions` remain public
types for application configuration. `OpenAIEmbeddingOptions` describes the
embedding constructor. For example, `OpenAIAPI` describes
`"responses" | "chat-completions"`; importing it does not load a runtime value.

`OpenAIPlugin` registers a provider with a Controller. Passing an executable model
to Controller already registers its provider; do not additionally register the
same provider ID with a plugin.

The plugin accepts the same protocol, connection and native request options as
`OpenAIChat`, except `model`: the registered factory selects that per request.
Set credentials before attaching the plugin so the SDK can resolve its connection.
For example, `new OpenAIPlugin({ api: "chat-completions", providerId: "gateway",
connectionId: "gateway-main", baseURL: "https://gateway.example/v1", temperature: 0.2 })`.
Omitted native request options are not supplied by Beavory.

Each new provider has a separate opaque connection identity; `withModel()` keeps
the existing client and identity. A Controller retains explicitly named executable
connections supplied to Session selection in its current runtime, including when
reopening a Session handle. After restart, recreate/register the original binding
with a stable `connectionId`; stored references do not contain executable clients
or credentials. Changing the endpoint or protocol under that ID is rejected.

## Structured output

A call with an `outputSchema` sends its JSON Schema as the protocol's native
field: `text.format` (`{ type: "json_schema", name, schema, strict }`) for
Responses and `response_format` (`{ type: "json_schema", json_schema: { name,
schema, strict } }`) for Chat Completions. Beavory still parses and checks the
final answer with the schema.

```ts
import { z } from "zod";

const agent = new Agent({ id: "triage", model });
const { output } = await agent.generate("The export button does nothing", {
  outputSchema: z.object({
    category: z.enum(["bug", "question"]),
    assignee: z.string().nullable(),
  }),
});
```

Strict mode is on by default (`strictOutput: true` in the constructor or
plugin options), so the provider constrains the answer to the schema. For
strict mode the adapter sends a copy of the schema with every object outside
`not` and `allOf` closed (`additionalProperties: false`, harmless since a Zod
object drops unknown keys), `oneOf` sent as `anyOf` (the same for the
non-overlapping branches of `z.discriminatedUnion()`)
and without the root `$schema`, so a plain `z.object()` works. Strict mode also
needs every field required: a field made optional with `.optional()` or
`.default()` rejects the call with `UnsupportedOption` before a Thread is
created. Use `.nullable()` instead, or set `strictOutput: false`. Other schemas
strict mode does not support are rejected by the provider on the first request,
and the execution fails with the provider's error. `strictOutput: false` sends
the schema as is with `strict: false`; the provider then gives no schema
guarantee and only Beavory's check remains.

With an `outputSchema`, the execution fails with an error naming the reason,
source `"provider"`, when the model gives no complete answer:

| Response | Error code |
| --- | --- |
| A refusal (a Responses `refusal` content part, Chat `message.refusal`) | `ProviderRefusal`, the refusal text in the message |
| Responses `status: "incomplete"` (`max_output_tokens`, `content_filter`) | `ProviderIncomplete` |
| Chat `finish_reason` `length` or `content_filter` | `ProviderIncomplete` |

Without an `outputSchema`, a refusal is ordinary text and a Chat answer cut at
`length` completes as before. With an `outputSchema`, `text.format`
(Responses) and `response_format` (Chat) in `modelOptions` or the constructor
are rejected with `UnsupportedOption`; other `text` settings, such as
`verbosity`, are kept beside the format. Without one they pass through
unchanged.

This is an early 0.x release. See the
[repository](https://github.com/beavory-ai/beavory) for complete contracts.

## Embeddings

```ts
import { OpenAIEmbedding } from "@beavory/openai";

const model = new OpenAIEmbedding({
  apiKey: process.env.OPENAI_API_KEY,
  model: "text-embedding-3-small",
  // Optional; values illustrate configuration rather than Beavory defaults.
  dimensions: 1024,
  timeout: 30_000,
  maxRetries: 3,
});

const vectors = await model.embedDocuments([
  "Employees receive twelve days of annual leave.",
  "Leave requests require manager approval.",
]);
const queryVector = await model.embedQuery("How many days of leave do employees get?");
```

The instance runs directly and matches the `EmbeddingModel` interface exported
by `@beavory/rag`. This package does not depend on RAG or its document parsers.

`model.ref` is readonly and frozen: `{ providerId: "openai", modelId: modelName }`
for the default OpenAI endpoint. Other endpoints include a stable `connectionId`
derived from a SHA-256 hash of the SDK-resolved base URL, ignoring trailing
slashes. The URL itself, API key and transport headers are not stored in the ref.
A vector store can receive this
instance as `embedding`, persist its identity and perform document/query embedding
without repeating the model configuration or dimensions:

```ts
import Database from "libsql";
import { LibsqlVectorStore } from "@beavory/libsql/vector";

const database = new Database("./vectors.db");
try {
  const store = new LibsqlVectorStore({ database, embedding: model });
  try {
    await store.insert(chunks);
    const results = await store.search("What does the handbook say?", { topK: 5 });
  } finally {
    await store.close();
  }
} finally {
  database.close();
}
```

Install `@beavory/libsql`, `libsql@0.5.29` and its optional peer `@beavory/rag`
to use that entry. The application owns and closes the native database.
Dimensions are inferred by the store from actual vectors. Changing the endpoint
changes the ref even when the model name and dimensions match, so a store rejects
the incompatible connection. Separate instances using the same endpoint share an
identity, and rotating an API key does not change it. The ref cannot detect
changed weights or routing behind an unchanged endpoint/model name.

| Constructor option | Behavior |
| --- | --- |
| `model` | Required model ID; choose an embedding model supported by the endpoint |
| SDK client settings | `apiKey`, `baseURL`, `defaultHeaders`, `organization`, `project`, `fetch`, `timeout`, `maxRetries`, etc. retain their official SDK behavior |
| `dimensions` | Optional requested vector length; support depends on the model |
| `user` | Optional native request user identifier |
| `encoding_format` | Optional `float` or `base64`; both return numeric arrays from Beavory |

`embedDocuments(input: readonly (string | { text: string })[], options?)` returns `Promise<number[][]>` in input
order, using response indices; items without an index are taken in response order. `embedQuery(input: string, options?)` returns
`Promise<number[]>`. Pass `{ signal }` to cancel: it goes to every request, an
aborted signal starts no further batch, and the call rejects with the signal's reason. Pass raw strings, Content[] or Chunk[] directly; objects
contribute only their text. Metadata, source, page numbers and position are not
sent to the model. Text/newlines are preserved and extracted text is snapshotted
when the call starts. Each input item remains one embedding unit, with no
automatic loading, chunking or concatenation. An empty document array returns
`[]` without sending a request.
Without `batchSize`, each nonempty method call makes one SDK embeddings call.
To split document arrays into requests and run them in parallel:

```ts
const embedding = new OpenAIEmbedding({
  apiKey: process.env.OPENAI_API_KEY,
  model: "text-embedding-3-small",
  batchSize: 100,
  concurrency: 3,
});
const vectors = await embedding.embedDocuments(chunks);
```

`batchSize` and `concurrency` must be positive safe integers. Concurrency defaults
to 1 and applies per embedDocuments call. With 101 inputs and batchSize 100,
requests contain 100 and 1 inputs. Every text remains unchanged; the result
contains one vector per input in its original order, even when requests finish
out of order. These settings are not sent to the provider; embedQuery is unchanged.

On failure, no new batches start. Already running requests settle before the
method throws the original failure; they may still incur charges. No partial
result is returned, and inconsistent vector dimensions across batches are rejected.
Provider errors and SDK retries keep their existing behavior. Beavory does not
count tokens, truncate text, infer limits or split rejected batches again.
The provider enforces its model and request-size limits.

Beavory forwards supplied options and leaves SDK defaults to the SDK. In the
currently installed SDK, omitting encoding_format uses base64 on the wire and
the SDK decodes it automatically. Explicit base64 responses are decoded by the
adapter; application results remain `number[]`/`number[][]`.

Both methods call `/embeddings`. For compatible endpoints requiring different
document/query parameters, supply their native JSON body fields:

```ts
const embedding = new OpenAIEmbedding({
  apiKey: process.env.EMBEDDING_API_KEY,
  baseURL: "https://openrouter.ai/api/v1",
  model: "your-embedding-model",
  documentOptions: { input_type: "search_document" },
  queryOptions: { input_type: "search_query" },
});
```

These optional objects override shared request fields for their respective
method. For endpoints using `task`, use that field instead, for example
`documentOptions: { task: "retrieval.passage" }` and
`queryOptions: { task: "retrieval.query" }`. Values depend on the endpoint/model.
Beavory snapshots the options, sends them unchanged, and never infers task names
or adds prefixes. Omitting them preserves the SDK/server defaults. Model, input,
connection settings and the two method option objects cannot be overridden
inside these objects. Endpoints using other wire protocols need their own
implementation of the embedding contract.

OpenAI SDK errors propagate unchanged, including native status/requestID fields
and timeout errors; a connection failure or SDK timeout gets `retryable: true`. Retry behavior is owned by the SDK. Invalid runtime input
uses BeavoryError; malformed vectors or response indices rejected by the adapter
use BeavoryError with source `provider`. No state is persisted and no Agent,
Controller, Session, initialization or extra plugin registration is required.

## Restoring native conversation state

For durable conversations, assign a stable, nonsecret connection identity:

```ts
const model = new OpenAIChat({
  connectionId: "primary-openai",
  model: "your-model",
  apiKey: process.env.OPENAI_API_KEY,
});
```

Recreate that binding after restart. Stored continuity includes provider,
connection, protocol and effective endpoint. API keys and transport headers are
not included in the descriptor. Unspecified connection IDs remain random and
isolated.

Native state of an answer (encrypted reasoning, item IDs, `reasoning_content`)
is replayed only to the model, connection, endpoint and protocol that produced
it, and only while the message content is unchanged. Otherwise the message is
rebuilt from its stored text, tool calls and tool results, and reasoning parts
are dropped. A Thread can therefore switch models, providers (for example an
OpenAI-compatible gateway under another `providerId`), connections and between
Responses and Chat Completions in either direction; switching back replays the
original native state again. A `context.prepare` hook that edits or redacts an
earlier answer sends the edited content.

Endpoints containing URL userinfo, a query or a fragment are stored as a SHA-256
fingerprint in connection descriptors and Responses continuity. HTTP still uses
the original SDK URL; ordinary endpoints are stored as they are. Neither the
connection ID nor its descriptor is forwarded as a native request parameter.

## Rerank candidates

```ts
import { OpenAIReranker } from "@beavory/openai";

const reranker = new OpenAIReranker({
  endpoint: "https://openrouter.ai/api/v1/rerank",
  apiKey: process.env.OPENROUTER_API_KEY!,
  model: "cohere/rerank-4-pro",
});
const ranked = await reranker.rerank("question", candidates, { topK: 5 });
```

Candidates can be strings, Content/Chunk objects or search results containing
`content.text`. Only text is sent. Results are `{ document: originalCandidate,
score: providerRerankScore }[]`, sorted descending; original retrieval scores
remain inside the candidate. `topK` defaults to 5, capped at candidate count;
optional `scoreThreshold` uses the provider's native scale. Empty input skips
HTTP. Pass `signal` in the method options to cancel the request and response
read, for example `{ signal: context.signal }` inside a Beavory tool; an aborted
signal rejects with its reason. `OpenAIReranker` implements the `Reranker`
interface from `@beavory/rag`.
Constructor requires a complete endpoint, API key and model; optional
`fetch` supplies the transport. The endpoint must accept
`{ model, query, documents: string[], top_n }` and return
`{ results: [{ index, relevance_score }] }`, as native Cohere and OpenRouter do.
No protocol inference, retries, hybrid fusion or context injection is performed.
Validation uses BeavoryError, as in the embedding adapter.
Native transport errors propagate (core `errorInfo` reports a network
failure, such as `ECONNRESET`, as `retryable`); HTTP errors use `RerankFailed` with
status details (`retryable` for 408, 429 and 5xx); malformed results use `InvalidData`/source `provider`.
Malformed call options (not an object, or a `signal` that is not an
`AbortSignal`) reject with `InvalidConfiguration` on both `rerank` and the
embedding methods, and so do a `topK` that is not a positive integer and a
`scoreThreshold` that is not finite on `rerank`.
