---
title: Streaming
description: What streaming is, a complete agent that streams its answer and tool progress, when to stream instead of calling generate(), how to render a UI from snapshots, and where to go next.
---

# Streaming

`agent.stream()` runs an execution and hands you its events while it happens: text as the model writes it, tool calls and the end of the run. `generate()` runs the same execution but only returns the result. Stream when a person is watching, so they see the answer forming instead of a blank screen, or when your code must react to a step while the run is still going.

## Quickstart

This agent searches a help center and streams its answer to the terminal, with a line for each search:

```ts
// stream.ts
import { Agent, stream, text, tool } from "@tessar/core";
import { createTool } from "@tessar/core/tool";
import { OpenAIChat } from "@tessar/openai";
import { z } from "zod";

const searchHelp = createTool({
  name: "search_help",
  description: "Search the help center articles.",
  inputSchema: z.object({ query: z.string() }),
  execute: ({ query }) => [`Data exports run every night at 02:00 UTC. (matched "${query}")`],
});

const helper = new Agent({
  id: "help-center",
  model: new OpenAIChat({ apiKey: process.env.OPENAI_API_KEY!, model: process.env.OPENAI_MODEL! }),
  instructions: "Answer questions about the product. Search the help center first.",
  tools: { search_help: searchHelp },
});

for await (const event of helper.stream("When do data exports run?")) {
  if (event.type === text.delta) process.stdout.write(event.payload.delta);
  if (event.type === tool.start) console.log(`[${event.payload.name} ${JSON.stringify(event.payload.arguments)}]`);
  if (event.type === stream.error) throw new Error(event.payload.error.message);
  if (event.type === stream.end && event.payload.error) throw new Error(event.payload.error.message);
}
```

Run it with `node --env-file=.env stream.ts` in a project set up as in [Installation](installation.md).

- Event names are plain strings such as `"text.delta"`. The exported constants (`text.delta`, `tool.start`, `stream.end` and so on) give you autocomplete and catch typos, and checking `event.type` narrows `event.payload` to the matching shape.
- `tool.start` fires when your function begins, `tool.update` for each `context.emit(progress)` it calls, and `tool.end` when it finishes. A failed tool does not end the run: `tool.end` carries the `error`, and the model receives the failure as the tool result.
- A run ends with `stream.end`, whose `status` is `"completed"`, `"stopped"` (a [limit](executions.md#limit-how-long-a-run-can-go) or a hook stopped it), `"cancelled"` or `"failed"` with `error` set. It pauses with `stream.suspended` when a tool is [waiting for an answer](tools.md#ask-the-user-before-continuing). `stream.error` means Tessar could not start or record the execution at all. Check both errors, as above; `generate()` throws in both cases.
- A stream has one reader. Iterating the same stream a second time throws `ConsumerAlreadyAttached`.

## When to stream

Stream when someone or something needs the execution's steps, not only its result.

| You need | Use |
| --- | --- |
| Only the final answer: a script, a background job, one request in your handler | `agent.generate()`, then read `result.output` |
| Progress from one execution while it runs | `agent.stream()`, as above |
| Every answer in a conversation that continues over time | `session.subscribe()` on a [Session](sessions-and-threads.md), which emits the same events |
| The answer in a browser, through your server | The [Client](client.md) |

## Render from snapshots

Building UI state from individual deltas is error-prone. Instead, render the snapshot that comes with every `state.changed` event:

```ts
import { stateChanged } from "@tessar/core";

for await (const event of helper.stream("When do data exports run?")) {
  if (event.type === stateChanged) render(event.payload.state); // render is your UI code
}
```

The snapshot holds the run's `status`, `messages`, `tools`, any pending `interrupt` and the last `error`. `messages` already includes the assistant message being written, so render `messages` and do not append `currentMessage` again.

- If your renderer is slow, you skip intermediate snapshots instead of falling behind: only the latest pending snapshot is kept.
- On a Session, read the latest snapshot at any time with `session.state.get()`.
- Snapshots are for display only. Do not send them to a model or save them as history; the in-progress draft is not a real message yet.

## Expand your streaming

| Goal | Start here |
| --- | --- |
| Stream a conversation | [Sessions and threads](sessions-and-threads.md) |
| Stream from a browser through a server | [Client](client.md) |
| Answer a paused tool and continue the stream | [Tools: ask the user before continuing](tools.md#ask-the-user-before-continuing) |
| Read token usage from `stream.end` or `generate()` | [Reference: UsageSummary](../reference/agent.md#usagesummary) |
| Handle a reader that falls behind (`ConsumerTooSlow`) | [Reference: input and stream events](../reference/events-and-hooks.md#input-and-stream) |
| See when the model starts writing a tool call, before it runs | [Reference: messages and parts](../reference/events-and-hooks.md#messages-and-parts) |
| Log or trace every event | [Logger](../plugins/logger.md) |

Every event, its payload and the order a run emits them are in the [Events and hooks reference](../reference/events-and-hooks.md).
