---
title: Agents
description: The Agent owns a model, instructions, tools and the loop. Learn execution IDs, limits, per-call overrides and signals.
---

# Agents

An `Agent` is the smallest runnable unit in Tessar. It owns a model, instructions, tools and the agent loop, and it runs on its own: no Controller, Session or `initialize()` is required.

## Why it exists

Most agent code is the same loop: call the model, run the tools it asks for, feed the results back, repeat until done. The Agent owns that loop so your code supplies only the parts that differ: a model, instructions and tools. It also owns the execution limits, so a confused model cannot loop forever.

## Create and run one

`id` and `model` are required. `instructions` accepts a string or ordered sections built with `buildInstruction()`.

```ts
import { Agent, buildInstruction } from "@tessar/core";
import { OpenAIChat } from "@tessar/openai";

const agent = new Agent({
  id: "assistant",
  model: new OpenAIChat({
    apiKey: process.env.OPENAI_API_KEY!,
    model: process.env.OPENAI_MODEL!,
  }),
  instructions: buildInstruction([
    { id: "base", order: 0, content: "You are a concise assistant." },
    { id: "style", order: 10, content: "Explain unfamiliar terms simply." },
  ]),
});

const result = await agent.generate("Explain what an agent loop does.");
console.log(result.status, result.usage.metrics);
```

`generate()` runs until the execution completes or suspends, and throws on an execution error. `stream()` runs the same execution but yields events as they happen; see [streaming](streaming.md).

Instruction sections have unique IDs. Lower `order` values come first and IDs break ties, so plugins can add sections without editing yours. Put stable sections before changing ones.

## Execution limits

Limits stop runaway executions. The defaults are 32 turns, 64 model attempts and 128 tool calls. Override any of them in the constructor:

```ts
const agent = new Agent({
  id: "assistant",
  model,
  limits: { maxTurns: 8, maxToolCalls: 20 },
});

console.log(agent.limits()); // { maxTurns: 8, maxModelAttempts: 64, maxToolCalls: 20 }
```

`agent.listTool()`, `agent.getModel()` and `agent.getInstruction()` read the constructor configuration. Per-call overrides and plugin changes never alter these defaults.

## Override one call

The second argument of `generate()` and `stream()` changes the model for that execution only:

```ts
await agent.generate("Explain briefly.", {
  model: "another-model-on-the-same-connection",
  modelOptions: { max_output_tokens: 1024 },
});
```

A string `model` keeps the default connection and credentials. A model instance (`{ model: otherOpenAIChat }`) uses its own connection. `modelOptions` replaces top-level values, including whole nested objects; nothing is deep-merged.

## Execution IDs, abort and signals

Every execution has an ID. Supply your own with `id`, or let Tessar generate one:

```ts
const events = agent.stream("Review this repository.", { id: "review-42" });
console.log(events.id); // "review-42"

// Cancel from the handle, or from anywhere that knows the ID.
await agent.abort("review-42", { reason: "user cancelled" });
```

To feed new information to a running execution, such as a webhook result, send a signal. It applies before the next model request:

```ts
await agent.sendSignal({
  streamId: "review-42",
  content: "The CI checks have passed.",
  tagName: "notification",
});
```

Signals become user messages. `await` confirms the input was received in memory, not that the model has answered.

## Direct calls have no shared history

Each direct `generate()` or `stream()` call starts with independent context. To continue a conversation, pass the earlier messages yourself, or use a Session:

```ts
import { HumanMessage } from "@tessar/core";

const next = await agent.generate([
  ...result.output,
  new HumanMessage("Now show a concrete example."),
]);
```

## Next

- [Tools](tools.md) give the Agent functions to call.
- [Streaming](streaming.md) covers events and state snapshots.
- [Sessions and threads](sessions-and-threads.md) add continuing conversations.
- The Guides section covers storage, the server and the client.
