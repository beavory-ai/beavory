---
title: Testing
description: Test agents, tools and plugins without a model provider using MockModel, ScriptedProvider and AgentHarness from @tessar/core/testing.
---

# Testing

`@tessar/core/testing` runs Agents against scripted model responses, so tests need no API key or network. `MockModel` is a model that plays one script entry per model call, so you can test your real Agent with it. `ScriptedProvider` is a model that replays responses you write. `AgentHarness` builds an Agent and an initialized Controller around it. To test a storage backend, use [`storageConformance`](storage.md#storageconformance).

## Usage example

```ts
import { Agent, AssistantMessage, MessageCodec } from "@tessar/core";
import { defineTool } from "@tessar/core/tool";
import { ScriptedProvider } from "@tessar/core/testing";
import { z } from "zod";

const add = defineTool({
  name: "add",
  description: "Add two numbers.",
  inputSchema: z.object({ a: z.number(), b: z.number() }),
  execute: ({ a, b }) => ({ sum: a + b }),
});

const model = new ScriptedProvider([
  // Turn 1: the model calls the tool.
  {
    response: {
      message: MessageCodec.encode(new AssistantMessage([
        { type: "tool-call", toolCallId: "call-1", toolName: "add", arguments: { a: 2, b: 3 } },
      ])),
      finishReason: "tool_calls",
    },
  },
  // Turn 2: the model answers.
  { text: "2 + 3 = 5" },
]);

const agent = new Agent({ id: "calculator", model, tools: { add } });
const outcome = await agent.generate("What is 2 + 3?");
console.log(outcome.status, model.calls.length); // "completed" 2
await agent.shutdown();
```

## MockModel

```ts
new MockModel(scripts: readonly MockModelScript[])
```

A `ModelAdapter` whose `ref` is `{ providerId: "mock", modelId: "test" }`. Model call number *n* plays `scripts[n]`. A call with no script left throws `ProviderError`, so the execution ends with a `"failed"` outcome (`error.code` `ProviderError`), which `generate()` resolves with. Use it as your Agent's `model`: `new Agent({ ...config, model: new MockModel([...]) })`. `withModel(modelId)` returns a copy with another model ID that shares `calls` and the position in the scripts.

The constructor checks every entry and throws `InvalidConfiguration` for an unknown key, a `text` or `reasoning` that is not a string or an array of strings, a tool call without a name or whose `input` is not a plain JSON object, and a `response` combined with `text`, `reasoning`, `toolCalls` or `finishReason`.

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
| `error` | `Error` | Throw this after streaming, to test failures and `model.recover`. |
| `gate` | `Promise<void>` | Wait for this promise before answering, to test concurrency and abort. Aborting the call while waiting throws `Cancelled`. |

| Property | Type | Description |
| --- | --- | --- |
| `ref` | `ModelRef` | `{ providerId: "mock", modelId: "test" }`. |
| `calls` | `ModelRequest[]` | Every request received, in order and frozen. Assert on instructions, messages, tools and `output` (the structured output format of a call with `outputSchema`) here. |

```ts
import { Agent } from "@tessar/core";
import { defineTool } from "@tessar/core/tool";
import { MockModel } from "@tessar/core/testing";
import { z } from "zod";

const add = defineTool({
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

## ScriptedProvider

```ts
new ScriptedProvider(scripts: readonly ModelScript[])
```

A `ModelAdapter` whose `ref` is `{ providerId: "scripted", modelId: "test" }`. Model call number *n* plays `scripts[n]`. A call with no script left throws `ProviderError`, so the execution ends with a `"failed"` outcome (`error.code` `ProviderError`), which `generate()` resolves with. Use it as an Agent's `model`, or register it as a provider; `withModel(modelId)` returns a copy with another model ID that shares the scripts and calls.

| `ModelScript` field | Type | Description |
| --- | --- | --- |
| `text` | `string` | Answer with one assistant text message. Default `""`. |
| `textDeltas` | `readonly string[]` | Answer with one assistant text message streamed as one `text.delta` event per entry; the message text is the entries joined. |
| `response` | `ModelResponse` | Answer with this exact response instead, such as a message with tool calls. |
| `usage` | `Partial<TokenCounts>` | Token counts to report. |
| `chunks` | `readonly ModelChunk[]` | Stream these chunks instead of the generated part events. |
| `error` | `Error` | Throw this after streaming, to test failures and `model.recover`. |
| `gate` | `Promise<void>` | Wait for this promise before answering, to test concurrency and abort. Aborting the call throws `Cancelled`. |

| Property | Type | Description |
| --- | --- | --- |
| `ref` | `ModelRef` | `{ providerId: "scripted", modelId: "test" }`. |
| `calls` | `ModelRequest[]` | Every request received, in order. Assert on instructions, messages, tools and `output` (the structured output format of a call with `outputSchema`) here. |

## AgentHarness

```ts
AgentHarness.create(options?: {
  modelScripts?: readonly ModelScript[];
  plugins?: readonly Plugin[];
  backend?: StorageBackend;
  instructions?: string;
  limits?: Partial<StreamLimits>;
  tools?: AgentTools;
  toolConcurrency?: number;
  contextSchema?: z.ZodType;
}): Promise<AgentHarness>
```

Builds an Agent with ID `test-agent` on a `ScriptedProvider`, and an initialized Controller with ID `test-controller` that uses `backend` (default: a new in-memory backend) and your `plugins`. Because the IDs are fixed, dispose one harness before creating the next in the same process; otherwise the constructor throws `RegistrationConflict`.

```ts
import { stream } from "@tessar/core";
import { AgentHarness } from "@tessar/core/testing";

const harness = await AgentHarness.create({ modelScripts: [{ text: "Hi Alex" }] });
try {
  const session = await harness.controller.createSession({ threadId: "t1" });
  const ended = new Promise(resolve => session.subscribe(stream.end, resolve));
  await session.followUp("Hello");
  await ended;
  console.log(harness.provider.calls[0]?.messages.length);
} finally {
  await harness.dispose();
}
```

| Member | Type | Description |
| --- | --- | --- |
| `agent` | `Agent` | The Agent. |
| `controller` | `Controller` | The initialized Controller. Create Sessions from it. |
| `provider` | `ScriptedProvider` | The scripted model; read `provider.calls`. |
| `backend` | `StorageBackend` | The storage backend. |
| `collect(stream)` | `Promise<StreamEvent[]>` | Reads a `Stream` to the end and returns its events. Throws the error of a `stream.error` event. |
| `records(streamId)` | `Promise<{ stream, turns, attempts, tools, messages }>` | The execution records of one Stream and the messages of its Thread. |
| `checkpoint(threadId)` | `Promise<Checkpoint>` | The Thread's current checkpoint. |
| `createThread(options?)` | `Promise<ThreadInfo>` | Creates a Thread directly in the backend. Options: `id`, `title`, `scope`, `instructions`, `messages`, `metadata`. |
| `admit(request, target?)` | `Stream` | Starts an execution from a low-level request. Its request type is not exported; prefer Sessions or `agent.stream()`. |
| `dispose()` | `Promise<void>` | Disposes the Controller, which also closes `backend`. |

## Related

- [Storage](storage.md)
- [Model providers](model-provider.md)
- [Agent](agent.md)
- [Session](session.md)
