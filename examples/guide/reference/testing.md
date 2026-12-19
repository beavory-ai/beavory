---
title: Testing
description: Test agents, tools and plugins without a model provider using ScriptedProvider and AgentHarness from @tessar/core/testing.
---

# Testing

`@tessar/core/testing` runs Agents against scripted model responses, so tests need no API key or network. `ScriptedProvider` is a model that replays responses you write. `AgentHarness` builds an Agent and an initialized Controller around it. To test a storage backend, use [`storageConformance`](storage.md#storageconformance).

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
| `calls` | `ModelRequest[]` | Every request received, in order. Assert on instructions, messages, tools and `output` (the structured output format of an Agent with `outputSchema`) here. |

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
  outputSchema?: z.ZodType;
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
