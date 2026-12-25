---
title: Testing
description: Test agents, tools and plugins without a model provider using MockModel from @beavory/core/testing.
---

# Testing

`@beavory/core/testing` runs Agents against scripted model responses, so tests need no API key or network. `MockModel` is a model that plays one script entry per model call, so you can test your real Agent with it. To test Sessions and storage, build your own Controller around the Agent ([below](#test-with-storage-and-sessions)). To test a storage backend, use [`storageConformance`](storage.md#storageconformance). To test RAG code without an embedding API, use `MockEmbedding` and `MockReranker` from [`@beavory/rag/testing`](rag.md#testing), and to test a vector store, [`vectorStoreConformance`](rag.md#vectorstoreconformance) from `@beavory/rag/testing/vector-store-conformance`.

## Usage example

```ts
import { Agent } from "@beavory/core";
import { createTool } from "@beavory/core/tool";
import { MockModel } from "@beavory/core/testing";
import { z } from "zod";

const add = createTool({
  name: "add",
  description: "Add two numbers.",
  inputSchema: z.object({ a: z.number(), b: z.number() }),
  execute: ({ a, b }) => ({ sum: a + b }),
});

const model = new MockModel([
  // Model call 0: the model calls the tool, as call-0-0.
  { toolCalls: [{ name: "add", input: { a: 2, b: 3 } }] },
  // Model call 1: the model answers, streamed in two deltas.
  { text: ["2 + 3 ", "= 5"] },
]);

const agent = new Agent({ id: "calculator", model, tools: { add } });
try {
  const outcome = await agent.generate("What is 2 + 3?");
  console.log(outcome.status, model.calls.length); // "completed" 2
  console.log(model.calls[1]?.messages.at(-1)?.toolCallId); // "call-0-0"
} finally {
  await agent.shutdown();
}
```

## MockModel

```ts
new MockModel(scripts: readonly MockModelScript[])
```

A `ModelAdapter` whose `ref` is `{ providerId: "mock", modelId: "test" }`. Model call number *n* plays `scripts[n]`. A call with no script left throws `ProviderError`, so the execution ends with a `"failed"` outcome (`error.code` `ProviderError`), which `generate()` resolves with. Use it as your Agent's `model`: `new Agent({ ...config, model: new MockModel([...]) })`. `withModel(modelId)` returns a copy with another model ID that shares `calls` and the position in the scripts.

The constructor checks every entry and throws `InvalidConfiguration` for an unknown key, a field of the wrong type (for example a `text` that is not a string or an array of strings, or a `usage` with an unknown key or a count that is not `null` or a nonnegative integer), a tool call with an unknown key, without a name or whose `input` is not a plain JSON object, a `response` combined with `text`, `reasoning`, `toolCalls` or `finishReason`, and an `error` combined with `response`, `finishReason` or `usage`.

A script entry describes one assistant message: a reasoning part when `reasoning` is given, then a text part when `text` is given (or an empty text when the entry has no `reasoning` and no `toolCalls`), then one tool-call part per `toolCalls` entry. The tool calls run the Agent's real tools, and their results reach the next model call. For structured output, write the JSON answer in `text`.

| `MockModelScript` field | Type | Description |
| --- | --- | --- |
| `text` | `string \| readonly string[]` | Assistant text. An array streams one `text.delta` event per entry and the text is their join. |
| `reasoning` | `string \| readonly string[]` | Reasoning text, streamed like `text` as `reasoning.delta` events, placed before the text part. |
| `toolCalls` | `readonly { name: string; input: JsonObject }[]` | Tool calls placed after the text. Their IDs are `call-<call index>-<call position>`, both 0-based, so the first call of the first model call is `call-0-0`. |
| `finishReason` | `string` | Default `"tool_calls"` when `toolCalls` is non-empty, otherwise `"stop"`. |
| `usage` | `Partial<TokenCounts>` | Token counts to report. |
| `response` | `ModelResponse` | Low level: answer with this exact response. Cannot be combined with `text`, `reasoning`, `toolCalls` or `finishReason`. |
| `chunks` | `readonly ModelChunk[]` | Low level: stream these chunks instead of the generated part events. |
| `error` | `Error` | Throw this instead of answering, to test failures and `model.recover`. It is thrown after `chunks`, or after the parts that `reasoning`, `text` and `toolCalls` describe have started and streamed their deltas, without ending them, so you can test a provider that fails mid-answer. Cannot be combined with `response`, `finishReason` or `usage`, which describe a completed answer. |
| `gate` | `Promise<void>` | Wait for this promise before answering, to test concurrency and abort. Aborting the call while waiting throws `Cancelled`. |

| Property | Type | Description |
| --- | --- | --- |
| `ref` | `ModelRef` | `{ providerId: "mock", modelId: "test" }`. |
| `calls` | `ModelRequest[]` | Every request received, in order and frozen. Assert on instructions, messages, tools and `output` (the structured output format of a call with `outputSchema`) here. |

## Test with storage and Sessions

`@beavory/core/testing` has no prebuilt runtime: build the Controller your application builds, with its plugins and storage, and give its Agent a `MockModel`. Register the backend you want to test through a plugin; without one the Controller uses an in-memory backend.

```ts
import { Agent, Controller, createMemoryBackend, stream } from "@beavory/core";
import { MockModel } from "@beavory/core/testing";

const model = new MockModel([{ text: "Hi Alex" }]);
const agent = new Agent({ id: "assistant", model });
const backend = createMemoryBackend();
const controller = new Controller({
  id: "my-app",
  agent,
  plugins: [{ id: "test-storage", setup(beavory) { beavory.storage.register(backend); } }],
});
await controller.initialize();
try {
  const session = await controller.createSession({ threadId: "t1" });
  const ended = new Promise(resolve => session.subscribe(stream.end, resolve));
  await session.followUp("Hello, I am Alex.");
  await ended;
  console.log(model.calls.length, model.calls[0]?.messages.at(-1)?.role); // 1 "user"
} finally {
  await controller.dispose(); // also closes backend
}
```

## Related

- [Storage](storage.md)
- [Model providers](model-provider.md)
- [Agent](agent.md)
- [Session](session.md)
- [RAG testing](rag.md#testing)
