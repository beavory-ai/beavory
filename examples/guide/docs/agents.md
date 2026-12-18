---
title: Agents
description: Create an Agent, choose between an Agent, a Controller with Sessions, or a Graph, and configure instructions, limits, models and running executions.
---

# Agents

An `Agent` is the smallest runnable unit in Tessar. It holds a model, instructions and tools, and runs the agent loop: call the model, run the tools it asks for, send the results back, and repeat until the model answers. Each run of that loop is called an **execution**. An Agent runs on its own; it does not need a Controller or Session.

## Quickstart

```ts
import { Agent } from "@tessar/core";
import { OpenAIChat } from "@tessar/openai";

const agent = new Agent({
  id: "assistant",
  model: new OpenAIChat({
    apiKey: process.env.OPENAI_API_KEY!,
    model: process.env.OPENAI_MODEL!,
  }),
  instructions: "You are a concise assistant.",
});

const result = await agent.generate("Explain what an agent loop does.");
console.log(result.status); // "completed"
```

Save it as `agent.ts` in a project from the [installation](installation.md) page and run `node --env-file=.env agent.ts`.

- `id` and `model` are required. Only one Agent per `id` can exist in a process at a time; `await agent.shutdown()` releases the ID.
- `generate()` returns when the execution completes, stops or waits for input, and throws if it fails. [`stream()`](streaming.md) runs the same execution and yields events as they happen.
- Add tools with the `tools` option; see [Tools](tools.md).

## Choose Agent, Controller and Session, or Graph

Start with the simplest option that does the job.

**Use an Agent directly** for a script, a CLI command or one request in a server handler: a question goes in, an answer comes out. Each call starts with no memory of earlier calls, and nothing is stored after the process exits.

**Add a Controller and Session** when you need any of these:

- a conversation that remembers earlier messages, stored in a Thread
- plugins, such as logging, workspace tools or approval hooks
- storage in a database, so conversations and paused runs survive a restart
- a queue for messages that arrive while the agent is still working

A Controller wraps one Agent and owns its plugins and storage. A Session, created from the Controller, is one conversation. See [Controller](controller.md) and [Sessions and threads](sessions-and-threads.md).

**Use a Graph** when the work has fixed steps you decide in code: research, then summarize, then wait for a person to approve. Steps can call Agents or run plain TypeScript, and the graph keeps typed state between them. Inside one step the model decides what to do; the graph decides which step runs next. See [Graphs](graph.md).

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
| Give the Agent functions to call | [Tools](tools.md) |
| Show progress and text as it arrives | [Streaming](streaming.md) |
| Add plugins and storage | [Controller](controller.md) |
| Hold a conversation | [Sessions and threads](sessions-and-threads.md) |
| Build a multi-step workflow | [Graphs](graph.md) |
| Test an Agent without a real model | [Reference: Testing](../reference/testing.md) |
| See every option and method | [Reference: Agent](../reference/agent.md) |
