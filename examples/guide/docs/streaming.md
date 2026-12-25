---
title: Streaming
description: Stream an execution's events as they happen. Learn the events and their order, text deltas, tool progress, how a run ends, snapshots for UIs, keeping up with the stream, cancelling, and streaming over HTTP.
---

# Streaming

`agent.stream()` runs an execution and hands you its events while it happens: text as the model writes it, tool calls and their progress, and the end of the run. `generate()` runs the same execution but only returns the result. Stream when a person is watching, so they see the answer forming instead of a blank screen, or when your code must react to a step while the run is still going.

The same events reach every consumer in Beavory: a [Session](sessions-and-threads.md) emits them through `session.subscribe()`, [plugins](../plugins/plugins-and-hooks.md) receive them as hooks, and the [server](server/index.md) turns them into state snapshots for browsers.

## Quickstart

This agent searches a help center and streams its answer to the terminal, with a line for each search:

```ts
// stream.ts
import { Agent, stream, text, tool } from "@beavory/core";
import { defineTool } from "@beavory/core/tool";
import { OpenAIChat } from "@beavory/openai";
import { z } from "zod";

const searchHelp = defineTool({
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
  if (event.type === tool.start) console.log(`[${event.payload.toolName} ${JSON.stringify(event.payload.arguments)}]`);
  if (event.type === stream.error) throw new Error(event.payload.error.message);
  if (event.type === stream.end && event.payload.error) throw new Error(event.payload.error.message);
}
```

Run it with `node --env-file=.env stream.ts` in a project set up as in [Installation](installation.md). It prints something like:

```text
[search_help {"query":"data export schedule"}]
Data exports run every night at 02:00 UTC.
```

The first line appears when `search_help` starts running. The answer then appears a few words at a time, one `text.delta` event per chunk the provider sends. The loop ends by itself after `stream.end`.

- Event names are plain strings such as `"text.delta"`. The exported constants (`text.delta`, `tool.start`, `stream.end` and so on) give you autocomplete and catch typos, and checking `event.type` narrows `event.payload` to the matching shape.
- The two error checks matter. A failed run ends with a `stream.end` whose `error` is set, and a run Beavory couldn't start or record ends with `stream.error` instead; see [Handle the end of a run](#handle-the-end-of-a-run).
- A stream has one reader. Iterating the same stream a second time throws `ConsumerAlreadyAttached`.

## When to stream

Stream when someone or something needs the execution's steps, not only its result.

| You need | Use |
| --- | --- |
| Only the final answer: a script, a background job, one request in your handler | `agent.generate()`, then read `result.messages` |
| Progress from one execution while it runs | `agent.stream()`, as above |
| Every answer in a conversation that continues over time | `session.subscribe()` on a [Session](sessions-and-threads.md), which emits the same events |
| The answer in a browser, through your server | The [Client](client.md) |
| Logs or traces of every run, without changing the code that calls the Agent | A plugin such as the [Logger](../plugins/logger.md) |

## Events and their order

A run where the model calls one tool and then answers delivers these events, in this order:

```text
stream.started
input.received                    your input, as messages
turn.start                        turn 0
  model.start
    tool.call.start               the model starts writing a tool call
    tool.call.end                 ...and finishes it: name and arguments
    model.usage                   token counts for this request
    message.committed             the assistant message joins the history
  model.end
  tool.start                      your execute() begins
    tool.progress                   one per context.progress(), if any
    message.committed             the tool result joins the history
  tool.end
turn.end
turn.start                        turn 1
  model.start
    text.start
    text.delta                    repeated as the text arrives
    text.end                      the complete text
    model.usage
    message.committed
  model.end
turn.end
stream.end
```

Two more kinds of event are mixed in throughout. `checkpoint.committed` follows each [checkpoint](state-and-checkpoints.md#how-checkpoints-are-written) Beavory saves (a standalone Agent saves none until it pauses), and `state.changed` follows each event that changes the render snapshot; see [Render from snapshots](#render-from-snapshots). Ignore both if you don't need them.

What to expect from the order:

- **Turns.** Each turn is one model response plus the tools it asked for. The execution starts another turn after tools run, and ends after a response with no tool calls.
- **Text and tool calls can share a response.** A model may write some text and then call a tool in the same response, and may call several tools at once. Reasoning models add `reasoning.start`, `reasoning.delta` and `reasoning.end`, if the provider exposes reasoning.
- **Pauses and endings.** A tool that asks the user ends the stream with `stream.suspended` instead of `stream.end`. Cancelling adds `stream.cancel` before `stream.end`. A failed model request adds `model.error`.
- **Plugin-only events are not streamed.** Events that let a plugin change or decide something, such as `tool.before` or `context.prepare`, are hooks only. The stream carries the events that report what happened.

Every event has a `type`, a `payload`, a `timestamp`, the `streamId` and `threadId`, and a `sequence` number. The one exception is the `stream.error` sent when an execution fails before it starts, which has no `sequence`. `sequence` never goes down within one handle (`handleId`), but it is not a count or a unique ID: it can skip numbers, because hook-only events use them too, and it can repeat, because `state.changed` shares the number of the event that caused it. The first event you receive need not be 1, and a resume or recover runs on a new handle whose numbers start again. To order events, use `handleId` and `sequence` together with arrival order. Events of a Session itself, such as `session.*`, have no `handleId` and a separate counter per Session. Text and tool-call events also carry `messageId`, `partId` and `attemptId`, so you can tell which message and which model request they belong to. The [Events and hooks reference](../reference/events-and-hooks.md) lists every payload.

## Show text as it arrives

`text.delta` carries the next piece of text in `payload.delta`. Append the deltas in order to rebuild the text:

```ts
import { text } from "@beavory/core";

let answer = "";
for await (const event of helper.stream("When do data exports run?")) {
  if (event.type === text.delta) answer += event.payload.delta;
  if (event.type === text.end) console.log(event.payload.status, event.payload.text === answer); // "completed" true
}
```

- `text.end` carries the complete text of the part, so you don't need to collect deltas when you only want the final text of each part.
- `text.end` has `status: "interrupted"` when the response was cut off, for example by a cancel. The text you collected is then incomplete.
- One execution can produce several text parts: some text before a tool call, then more text in a later turn. Use `messageId` and `partId` to keep them apart instead of concatenating everything.
- If a model request fails and a plugin retries it, the retry is a new request with a new `attemptId`. Text from the failed attempt was never saved; drop it when a `model.error` arrives.

Code that rebuilds the conversation from deltas often gets these cases wrong. When you render a UI, use [snapshots](#render-from-snapshots) instead.

## Show tool progress

Each tool call produces two groups of events. The first group comes from the model writing the call; the second from your function running it:

```ts
import { tool } from "@beavory/core";

for await (const event of helper.stream("When do data exports run?")) {
  if (event.type === tool.call.end && event.payload.status === "completed")
    console.log("requested", event.payload.toolName, event.payload.arguments);
  if (event.type === tool.start) console.log("running", event.payload.toolName);
  if (event.type === tool.progress) console.log("progress", event.payload.progress);
  if (event.type === tool.end) console.log("finished", event.payload.status, event.payload.error?.message ?? "");
}
```

- `tool.call.start` and `tool.call.end` arrive while the model is still responding. At `tool.call.end` you know the name and arguments, but nothing has run yet and the arguments haven't been checked.
- `tool.start` fires when your `execute` begins, `tool.progress` for each `context.progress(progress)`, and `tool.end` when the call is settled. Match them with `toolExecutionId`. Calls still open when the execution stops or fails, and a call whose result was saved right before a crash, get no `tool.end`; read their stored `tool_executions` records instead.
- `tool.end` has a `status`: `"succeeded"`, `"failed"`, `"denied"` (a hook refused the call), `"interrupted"` (cancelled while running) or `"cancelled"` (cancelled before it started). A failed tool doesn't end the run: `tool.end` carries the `error`, and the model receives the failure as the tool result.
- Calls that never start get only `tool.end`: a call with invalid arguments, an unknown tool name, a call a hook denied, or one cancelled before its turn came.
- When several tools run in one turn, the `tool.start` events come as each call starts, but the `tool.end` events come after all of them have finished, in the order the model asked for them. Use `tool.progress`, or the snapshot's `tools`, for live per-call progress.
- A tool with `retry` that succeeds on its third attempt shows one `tool.start` and one `tool.end`; retries are not streamed.

See [Tools: report progress](tools.md#report-progress-and-stream-tool-events) for the tool side.

## Handle the end of a run

Every stream ends with exactly one of these events, and the loop finishes after it and the final `state.changed` snapshot:

| Last event | Meaning | `generate()` |
| --- | --- | --- |
| `stream.end`, status `"completed"` | The model gave its final answer | Returns |
| `stream.end`, status `"stopped"` | A [limit](executions.md#limit-how-long-a-run-can-go) was reached, or a plugin stopped the run; `reason` says which | Returns |
| `stream.end`, status `"cancelled"` | The execution was [cancelled](executions.md#cancel-an-execution); `reason` holds the reason | Returns |
| `stream.end`, status `"failed"` | The model provider or a plugin failed; `error` is set | Returns |
| `stream.end`, status `"interrupted"` | A tool was running when the execution stopped, so its outcome is unknown; `error` is set and `endedAt` is `null`. [Recover](state-and-checkpoints.md#recover-after-a-crash) it, or in a Session recover or abort it | Returns |
| `stream.suspended` | A tool is [waiting for an answer](tools.md#ask-the-user-before-continuing); `payload.interrupt` holds the question | Returns with status `"suspended"` |
| `stream.error` | No outcome: Beavory could not start, record or resume the execution, such as `StorageUnavailable` or a rejected resume answer (`InvalidData`) | Throws that error |

`stream.end` and `stream.suspended` carry the whole outcome, the same object `generate()` resolves with, whatever its status: `status`, `reason`, the `messages`, the token `usage`, the pending `interrupt` and the `error`, plus `threadId`, `streamId`, `startedAt` and `endedAt` (`null` while suspended). `stream.suspended` also carries the `checkpointId`. After a resume, `messages` covers the whole execution, including the messages from before the pause. [Control executions: handle a failed execution](executions.md#handle-a-failed-execution) explains the failure cases in detail.

A `stream.error` whose `payload.target` is `"consumer"` is different: your loop fell behind and was detached, but the execution itself is still running; see [Keep up with the stream](#keep-up-with-the-stream).

### Read token usage

`stream.end` carries the execution's token usage, the same value `generate()` returns as `result.usage`:

```ts
import { stream } from "@beavory/core";

for await (const event of helper.stream("Summarize the export documentation.")) {
  if (event.type === stream.end) {
    const { inputTokens, outputTokens } = event.payload.usage.metrics;
    console.log(inputTokens.knownTotal, outputTokens.knownTotal); // 1840 212
  }
}
```

Each metric adds up every model request in the execution. `knownTotal` is `null` when no request reported that number; providers report different metrics, and some report none. `coverage` says whether every request reported it (`"complete"`), only some did (`"partial"`), or none did (`"unavailable"`), so you know whether a total is a lower bound. Each turn's usage is also on `turn.end`, each request's on `model.usage`, and the running total on every `state.changed` snapshot. Token use of another Agent that a tool calls is not included. All metrics are listed in [UsageSummary](../reference/agent.md#usagesummary).

## Render from snapshots

Building UI state from individual deltas is error-prone: you have to merge text parts, track tool calls, handle retries and cancellations. Instead, render the snapshot that comes with every `state.changed` event. It is the complete current state of the run, so each one replaces the last:

```ts
import { stateChanged, type RuntimeState } from "@beavory/core";

function render(state: RuntimeState): string {
  const lines: string[] = [];
  for (const message of state.messages) {
    if (message.role !== "user" && message.role !== "assistant") continue;
    for (const part of message.content)
      if (part.type === "text") lines.push(`${message.role}: ${part.text}`);
  }
  for (const call of state.tools) lines.push(`[${call.toolName}: ${call.status} ${JSON.stringify(call.progress)}]`);
  if (state.interrupt) lines.push(`Waiting for your answer: ${JSON.stringify(state.interrupt.payload)}`);
  return lines.join("\n");
}

for await (const event of helper.stream("When do data exports run?")) {
  if (event.type === stateChanged) {
    console.clear();
    console.log(render(event.payload.state));
  }
}
```

The snapshot holds:

- `status`: `"running"` while the execution works, then its final status, such as `"completed"` or `"suspended"`.
- `messages`: the conversation so far, including the input and the assistant message being written. Parts of that draft carry a `status` of `"streaming"`, `"completed"` or `"interrupted"`. The draft is also in `currentMessage`, so render `messages` and don't append `currentMessage` again.
- `tools`: every tool call of the execution with its `toolName`, `status`, latest `progress`, `result` and `error`.
- `interrupt`: the pending question while a tool waits for an answer, otherwise `null`.
- `output`: with a call's [`outputSchema`](../reference/agent.md#agentcalloptions), the answer's JSON parsed so far while it streams, then the validated value when the execution completes. A partial value is not validated: fields are missing until the model writes them, and the last string or number can still grow. It starts at `null`, goes back to `null` at each model request of the Agent loop and keeps the last good value while the text cannot be parsed (for example, prose before the JSON). Without an `outputSchema` it is always `null`. Only the final value is checked; see the outcome's `output` and [Structured output](structured-output.md#stream-the-partial-object).
- `usage`: the execution's token usage so far, updated after each model request (providers report usage per request, not per token). When the execution ends or pauses it equals the outcome's `usage`; after a resume it includes the requests made before the pause.
- `reason`: the outcome's `reason` once the execution ends or pauses, otherwise `null`.
- `threadId` and `streamId`: the Thread and the execution the snapshot shows.
- `error`: the last error, if the run failed.

The last snapshot holds the same `status`, `reason`, `usage`, `interrupt` and `error` as the outcome, so a UI that renders only snapshots needs no other event.

Things to know:

- If your renderer is slow, you skip intermediate snapshots instead of falling behind: a reader keeps only the latest snapshot it hasn't received yet.
- Snapshots are immutable. Keep a reference to the last one, and compare references to see what changed.
- On a Session, read the latest snapshot at any time with `session.state.get()`, for example to draw the page before the first event.
- Snapshots are for display only. Do not send them to a model or save them as history: the draft is not a real message yet, and snapshots never cause storage writes.

## Keep up with the stream

The execution starts when you call `stream()`, not when you start reading. Events wait in a buffer until your loop takes them. Each reader's buffer holds at most 512 events or 4 MiB. When your loop falls further behind, Beavory detaches it: you receive a `stream.error` with `target: "consumer"` and the code `ConsumerTooSlow`, and then no more events. The execution itself keeps running to the end; only your view of it stopped.

Keep the loop fast. Write to the terminal or update a variable inside it, and move slow work, such as a database write per event, out of it:

```ts
import { stream, text } from "@beavory/core";

const pending: string[] = [];
const flush = setInterval(() => void saveDraft(pending.splice(0).join("")), 1000); // saveDraft is your function

for await (const event of helper.stream("Write a long troubleshooting guide.")) {
  if (event.type === text.delta) pending.push(event.payload.delta);
  if (event.type === stream.error && event.payload.target === "consumer") console.warn("Stopped following the run.");
}
clearInterval(flush);
```

`state.changed` events don't add to the 4 MiB, because only the latest one is kept. A renderer that uses snapshots and ignores the other events rarely falls behind.

## Stop reading, or cancel the run

Leaving the loop with `break` or `return`, or throwing inside it, only stops your reading. The execution keeps running, calling tools and spending tokens, until it ends by itself. To stop the work, cancel the execution:

```ts
import { stream } from "@beavory/core";

const run = helper.stream("Audit every help article.", { id: "audit-7" });
stopButton.onClick(() => void helper.abort("audit-7", { reason: "User pressed Stop" })); // stopButton is your UI

for await (const event of run) {
  if (event.type === stream.end) console.log(event.payload.status, event.payload.reason); // "cancelled" "User pressed Stop"
}
```

After `abort()`, keep reading: the stream delivers `stream.cancel` and `stream.end` with status `"cancelled"`, and the loop then ends by itself. [Control executions: cancel an execution](executions.md#cancel-an-execution) compares the ways to cancel and explains what happens to a tool that is running.

## Stream over HTTP

To show a run in a browser, put the Agent behind the [server](server/index.md) and read it with the [Client](client.md). The server's stream endpoint sends `state.changed` snapshots as server-sent events, not individual deltas: each event is the full state, so the browser renders it as it is and never merges anything. Disconnecting only stops that viewer; the run continues until it ends or someone calls the abort endpoint.

## Choosing generate, stream or snapshots

| Question | `generate()` | `stream()`, individual events | `stream()`, `state.changed` snapshots |
| --- | --- | --- | --- |
| What you get | The result, once | Every step as it happens | The complete state after every change |
| Good for | Scripts, jobs, API handlers | Logs, terminals, reacting to one event such as `tool.start` | Chat UIs, dashboards |
| Text | Read `result.messages` | Append `text.delta` yourself | Read `messages`; the draft is included |
| Tool progress | None | `tool.start`, `tool.progress`, `tool.end` | `tools[].status` and `progress` |
| Failure | Returns `"failed"` or `"interrupted"`; throws only without an outcome | `stream.end` with `error`, or `stream.error` | `status` and `error` |
| Falling behind | Not possible | Detached with `ConsumerTooSlow` | Older snapshots are skipped |

## Expand your streaming

| Goal | Start here |
| --- | --- |
| Stream a conversation | [Sessions and threads](sessions-and-threads.md) |
| Stream a typed JSON answer as it fills in | [Structured output](structured-output.md) |
| Stream from a browser through a server | [Client](client.md) |
| Answer a paused tool and continue the stream | [Tools: ask the user before continuing](tools.md#ask-the-user-before-continuing) |
| Cancel a run or send it new information | [Control executions](executions.md) |
| Log or trace every event | [Logger](../plugins/logger.md) |
| Test the events an Agent emits without a real model | [Reference: Testing](../reference/testing.md) |

Every event, its payload and the order a run emits them are in the [Events and hooks reference](../reference/events-and-hooks.md).
