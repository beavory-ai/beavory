---
title: Control executions
description: Write instructions, continue a conversation by hand, limit how long an execution runs, change the model for one call, and cancel or send new information to a running execution.
---

# Control executions

Each `generate()` or `stream()` call on an [Agent](agents.md) starts one **execution**: the loop of model requests and tool calls that ends with an answer. This page covers the settings and controls around that loop. Set defaults when you create the Agent, and override them for one call in the second argument of `generate()` or `stream()`.

## Write instructions

For a short prompt, pass a string. When different parts of your code, or plugins, add instructions, build named sections instead:

```ts
import { Agent, buildInstruction } from "@tessar/core";

const agent = new Agent({
  id: "support",
  model,
  instructions: buildInstruction([
    { id: "role", order: 0, content: "You answer billing questions." },
    { id: "style", order: 10, content: "Explain unfamiliar terms simply." },
  ]),
});
```

Sections with a lower `order` come first; an omitted `order` counts as 0, and IDs break ties. Section IDs must be unique. A plugin can add a section at any position without editing yours. Put sections that rarely change first, so providers that cache the start of a prompt can reuse it.

## Continue a conversation

Every `generate()` and `stream()` call starts fresh. To continue, pass the earlier messages with the new one:

```ts
import { HumanMessage } from "@tessar/core";

const question = new HumanMessage("Name one planet.");
const first = await agent.generate(question);
const next = await agent.generate([
  question,
  ...first.output,
  new HumanMessage("How far is it from the Sun?"),
]);
```

`first.output` holds only the messages the execution produced, not its input, so include the question yourself. If you are doing this for every call, switch to a [Session](sessions-and-threads.md), which stores the history for you. Message classes and content parts are in the [Messages reference](../reference/messages.md).

## Limit how long a run can go

Limits stop a confused model from looping forever. The defaults are 32 turns, 64 model attempts and 128 tool calls per execution. A **turn** is one model response plus the tools it asked for.

```ts
const agent = new Agent({
  id: "researcher",
  model,
  limits: { maxTurns: 8, maxToolCalls: 20 },
});

// Tighter limits for one call only:
await agent.generate("Quick question.", { limits: { maxTurns: 2 } });
```

When an execution reaches a limit, it ends with status `"stopped"` instead of `"completed"`, and `generate()` returns normally. Check `result.status` before you trust the answer.

## Change the model for one call

The second argument of `generate()` and `stream()` applies to that execution only:

```ts
await agent.generate("Summarize this report.", {
  model: "another-model-id",
  modelOptions: { max_output_tokens: 1024 },
});
```

A string `model` is a model ID on the same connection and credentials. Pass a model instance, such as another `OpenAIChat`, to use a different connection. `modelOptions` replaces top-level provider options; nested objects are replaced, not merged.

## Cancel or update a running execution

Give the execution an ID so other code can reach it:

```ts
const run = agent.stream("Review this repository.", { id: "review-42" });

// From a webhook handler: add information before the next model request.
await agent.sendSignal({
  streamId: "review-42",
  content: "The CI checks have passed.",
});

// From a cancel button:
await agent.abort("review-42", { reason: "user cancelled" });
```

Without `id`, Tessar generates one, available as `run.id` once the execution has started. Code that holds the handle can also cancel with `run.abort()`. A signal becomes a user message that the model sees before its next request. The `await` confirms Tessar received it, not that the model has answered. Executions that a Session started are cancelled with `session.abort()` instead.

## Next

| Goal | Start here |
| --- | --- |
| Let a Session keep the history and queue new messages | [Sessions and threads](sessions-and-threads.md) |
| Watch an execution's events as they happen | [Streaming](streaming.md) |
| Resume an execution after a restart | [State and checkpoints](state-and-checkpoints.md) |
| See every option and method | [Reference: Agent](../reference/agent.md) |
