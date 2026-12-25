---
title: OpenAI
description: OpenAIChat, OpenAIPlugin, OpenAIEmbedding and OpenAIReranker, from @beavory/openai.
---

# OpenAI

`@beavory/openai` connects models from OpenAI and from any endpoint that speaks the same protocol. This page lists the API; see the [OpenAI guide](../integrations/openai.md) for examples and provider notes.

## Usage example

```ts
import { Agent } from "@beavory/core";
import { OpenAIChat } from "@beavory/openai";

const agent = new Agent({
  id: "assistant",
  model: new OpenAIChat({ apiKey: process.env.OPENAI_API_KEY!, model: process.env.OPENAI_MODEL! }),
});
```

## OpenAIChat

A model for `Agent`. It implements [`ModelAdapter`](model-provider.md#modeladapter) and [`Model`](model-provider.md#model-and-modelprofile).

### new OpenAIChat()

```ts
new OpenAIChat(options: OpenAIChatOptions)
```

| `OpenAIChatOptions` field | Type | Default | Description |
| --- | --- | --- | --- |
| `model` (required) | `string` | | Model ID. |
| `api` | `OpenAIAPI` | `"responses"` | `"responses"` or `"chat-completions"`. |
| `providerId` | `string` | `"openai"` | Provider ID in model references. It does not change the protocol. |
| `connectionId` | `string` | from the endpoint | Names the connection in model references. |
| `strictOutput` | `boolean` | `true` | Strict mode for structured output. The provider enforces the schema but rejects schemas strict mode does not support. |
| client settings | OpenAI SDK `ClientOptions` | the SDK's | `apiKey`, `baseURL`, `defaultHeaders`, `maxRetries`, `timeout` and the others. |
| request options | `OpenAIModelOptions` or `OpenAIChatModelOptions` | none | Native options of the chosen API, such as `reasoning` or `reasoning_effort`. `modelOptions` of a call override them. |

### withModel()

```ts
withModel(modelId: string): OpenAIChat
```

Another model on the same connection and API.

### profile()

```ts
profile(): Readonly<ModelProfile>
```

Name, limits, capabilities and pricing from the data this process holds. No request is made. An endpoint that is not listed on models.dev gives an empty profile.

### refreshProfile()

```ts
refreshProfile(options?: { signal?: AbortSignal }): Promise<ModelProfile>
```

Downloads the models.dev data for the whole process and returns this model's profile. It never rejects: after a failure the data already held stays in use.

### models()

```ts
models(): readonly ModelProfile[]
```

Profiles of the models of this endpoint's provider, the selected model first.

### effortOptions()

```ts
effortOptions(level: string, options: JsonObject): JsonObject
```

The request options for an effort level. [`session.model.setEffort()`](session.md#modelseteffort) uses it.

### validate()

```ts
validate(request: ModelRequest): void
```

Throws if this model cannot serve the request. The Agent calls it.

### stream()

```ts
stream(request: ModelRequest, context: ModelCallContext): AsyncIterable<ModelChunk>
```

Sends one model request. The Agent calls it; use `agent.stream()` in an application.

## new OpenAIPlugin()

```ts
new OpenAIPlugin(options: OpenAIPluginOptions)
```

Registers the provider on a Controller, so Agents and Sessions can select its models by ID, such as `"openai/<model>"`. `OpenAIPluginOptions` is `OpenAIChatOptions` without `model`.

## OpenAIEmbedding

An [`EmbeddingModel`](rag.md#embeddingmodel) for RAG.

### new OpenAIEmbedding()

```ts
new OpenAIEmbedding(options: OpenAIEmbeddingOptions)
```

| `OpenAIEmbeddingOptions` field | Type | Default | Description |
| --- | --- | --- | --- |
| `model` (required) | `string` | | Embedding model ID. |
| `batchSize` | `number` | all in one request | Most documents per request. |
| `concurrency` | `number` | `1` | Requests sent at the same time. |
| `documentOptions`, `queryOptions` | `JsonObject` | none | Request options only for documents or only for queries. |
| client settings and request options | the SDK's types | the SDK's | As for `OpenAIChat`, such as `apiKey`, `baseURL` and `dimensions`. |

### embedDocuments()

```ts
embedDocuments(input: readonly (string | { text: string })[], options?: { signal?: AbortSignal }): Promise<number[][]>
```

One vector per document, in the same order.

### embedQuery()

```ts
embedQuery(input: string, options?: { signal?: AbortSignal }): Promise<number[]>
```

The vector of a search query.

## OpenAIReranker

A [`Reranker`](rag.md#reranker) for services with a rerank endpoint. See [OpenAIReranker in the RAG reference](rag.md#openaireranker).

### new OpenAIReranker()

```ts
new OpenAIReranker(options: { endpoint: string; apiKey: string; model: string; fetch?: typeof fetch })
```

### rerank()

```ts
rerank<T extends RerankDocument>(query: string, candidates: readonly T[], options?: RerankOptions): Promise<RerankResult<T>[]>
```

The best candidates as `{ document, score }`. `RerankOptions` is `{ topK?, scoreThreshold?, signal? }`; `topK` defaults to 5.

## Related

- [OpenAI guide](../integrations/openai.md)
- [Model providers](model-provider.md)
- [RAG](rag.md)
