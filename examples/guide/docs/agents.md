---
title: Agents
description: What an Agent is, a complete agent with a tool, when to use an Agent instead of a Session or a Graph, how an execution runs and ends, generate() versus stream(), reading the output, and using an Agent from scripts and request handlers.
---

# Agents

An Agent uses a model and your tools to finish an open-ended task. You give it a goal; it decides which tools to call, reads their results, and keeps going until the model gives a final answer or a limit stops it. Each of these runs is an **execution**.

An Agent runs on its own. It needs no server, database or setup step, so you can call it from a script, a CLI command or a request handler. When you need conversations that last, storage or plugins, you add them around the same Agent.

## Quickstart

A tool is a typed function the model can call. This agent answers with a tool that looks up an order:

```ts
// agent.ts
import { Agent } from "@beavory/core";
import { defineTool } from "@beavory/core/tool";
import { OpenAIChat } from "@beavory/openai";
import { z } from "zod";

const getOrder = defineTool({
  name: "get_order",
  description: "Look up an order by its number.",
  inputSchema: z.object({ orderId: z.string() }),
  execute: ({ orderId }) => ({ orderId, status: "shipped", eta: "Friday" }),
});

export const support = new Agent({
  id: "support",
  model: new OpenAIChat({ apiKey: process.env.OPENAI_API_KEY!, model: process.env.OPENAI_MODEL! }),
  instructions: "You answer questions about orders. Use get_order to check an order.",
  tools: { get_order: getOrder },
});

const result = await support.generate("Where is order 42?");
if (result.status !== "completed") throw new Error(result.error?.message ?? result.status);
for (const message of result.messages)
  for (const part of message.content)
    if (part.type === "text") console.log(part.text); // "Order 42 has shipped and should arrive on Friday."
```

Run it with `node --env-file=.env agent.ts` in a project set up as in [Installation](installation.md).

When `generate()` runs, Beavory sends the model your instructions, the question and a description of `get_order`. The model can't look the order up itself, so it answers with a request to call `get_order` with `{ "orderId": "42" }`. Beavory checks those arguments against `inputSchema`, runs `execute`, and sends the model the result. Now the model has what it needs and answers in text. A response without tool calls ends the execution, and `generate()` returns.

- `result.messages` holds the messages the execution produced: the tool call, its result and the final answer. See [Read the output](#read-the-output).
- `result.status` says how the execution ended: `"completed"` here. See [How an execution runs](#how-an-execution-runs) for the others.
- The model sees each tool under its key in `tools` (here `get_order`), with its `description` and `inputSchema`. Arguments that don't match the schema go back to the model as an error, so it can try again. See [Tools](tools.md).

## When to use an Agent

Use an Agent when the steps aren't known in advance: the model decides what to call and when it is done.

| You need | Use |
| --- | --- |
| One question in, one answer out: a script, a CLI command, one request in your handler | The Agent directly, as above |
| A conversation that remembers earlier messages, storage that survives a restart, plugins | The same Agent inside a [Controller with Sessions](controller.md) |
| Fixed steps you decide in code, such as research, then summarize, then wait for approval | A [Graph](graph.md) whose steps call Agents |
| One typed decision, such as a category or a yes/no | [TypeSafe](typesafe.md) |

## How an execution runs

An execution is a loop of **turns**. In each turn, Beavory sends the model a request with the instructions, the conversation so far and the descriptions of all tools, and the model responds. If the response asks for tools, Beavory runs them, adds their results to the conversation and starts the next turn. If it asks for none, the execution is complete.

```text
input -> turn 1: model asks for get_order -> run get_order
      -> turn 2: model answers in text    -> completed
```

The model decides how many turns it needs. A simple question takes one turn; a research task can take dozens. An execution ends in one of these ways:

| `status` | When | What you have |
| --- | --- | --- |
| `"completed"` | The model answered without asking for more tools | The answer is the last message in `messages` |
| `"stopped"` | A [limit](executions.md#limit-how-long-a-run-can-go) was reached, by default 32 turns, 64 model requests or 128 tool calls, or a plugin stopped it | The work so far; `messages` may end without an answer |
| `"suspended"` | A tool is [waiting for a person](tools.md#ask-the-user-before-continuing) | `result.interrupt` holds the question; answer it with `agent.generate({ resume: { interrupt, value } })` |
| `"cancelled"` | Someone [cancelled](executions.md#cancel-an-execution) the execution | The work done before the cancel |
| `"failed"` | The model provider failed (for example a rate limit), a plugin failed, or the model sent an invalid response | `result.error` describes it |
| `"interrupted"` | The execution stopped while a tool was running, and whether the tool's action happened is unknown | `result.error` describes it; [recover](state-and-checkpoints.md#recover-after-a-crash) the execution |

`generate()` returns in all of these cases, including provider failures, so always check `result.status` before you use the answer. It throws only when nothing ran or the outcome couldn't be recorded: an invalid option, a `signal` that was already aborted, or Beavory unable to start or record the execution (for example `StorageUnavailable`). [Handle a failed execution](executions.md#handle-a-failed-execution) shows how to handle both.

A tool that throws does not fail the execution. The model receives the error message as the tool's result and can try something else or explain the problem to the user; see [Tools: handle errors](tools.md#handle-errors).

Each `generate()` or `stream()` call starts a new conversation. The model doesn't see earlier calls unless you pass their messages in, or use a [Session](sessions-and-threads.md), which keeps the history for you. See [Continue a conversation](executions.md#continue-a-conversation).

## Write instructions

`instructions` is the system prompt: what the model reads before every request in every execution. Use it to say who the Agent is, what it should and shouldn't do, and how to use its tools:

```ts
const support = new Agent({
  id: "support",
  model,
  instructions: [
    "You answer customer questions about orders for an online bookshop.",
    "Always check an order with get_order before you say anything about its status.",
    "If get_order finds no order, ask the customer to check the number. Never guess.",
    "You can't issue refunds. Offer to open a ticket instead.",
    "Answer in two or three sentences.",
  ].join("\n"),
  tools: { get_order: getOrder },
});
```

Instructions and tool descriptions work together. The tool's `description` says what one tool does and what it returns; the instructions say when to prefer one tool over another and what to do with the results. Keep facts that change per request, such as the user's name or today's date, out of the Agent's `instructions`: put them in the message, or add them per request from a plugin.

When several parts of your code, or plugins, contribute to the prompt, build it from ordered sections with `buildInstruction()`. Putting stable sections first also lets providers cache the start of the prompt. See [Control executions: build instructions from sections](executions.md#build-instructions-from-sections).

## Get the answer: generate or stream

`generate()` waits for the execution to end and returns the result. `stream()` runs the same execution and gives you its events while it happens:

```ts
import { text } from "@beavory/core";

// Wait for the result:
const result = await support.generate("Where is order 42?");
if (result.status !== "completed") console.error(result.status, result.error?.message);

// Or show the answer as it is written:
for await (const event of support.stream("Where is order 42?")) {
  if (event.type === text.delta) process.stdout.write(event.payload.delta);
}
```

| | `generate()` | `stream()` |
| --- | --- | --- |
| Returns | A promise of the result | An async iterable of events, right away |
| You see | The end result: `status`, `messages`, `usage` | Text as it is written, tool calls and progress, then `stream.end` with the same result |
| Use it for | Scripts, jobs, API handlers that answer once | Terminals and UIs where a person watches, or code that reacts to a step |

Both start the execution immediately and accept the same options. `generate()` is a stream that Beavory reads for you. See [Streaming](streaming.md) for the events and their order.

## Read the output

`result.messages` is an array of messages, in the order the execution produced them. Each message has a `role` and a `content` array of parts:

```ts
// [
//   { role: "assistant", content: [{ type: "tool-call", toolCallId: "call_1", toolName: "get_order", arguments: { orderId: "42" } }] },
//   { role: "tool", toolCallId: "call_1", content: [{ type: "data", data: { orderId: "42", status: "shipped", eta: "Friday" } }] },
//   { role: "assistant", content: [{ type: "text", text: "Order 42 has shipped and should arrive on Friday." }] },
// ]
```

There is no single `text` field, because an execution can produce text in several messages: a short note before a tool call, then the answer. To get the answer, read the text parts of the last assistant message:

```ts
import type { StreamOutcome } from "@beavory/core";

function answerText(result: StreamOutcome): string {
  const last = result.messages.at(-1);
  if (last?.role !== "assistant") return "";
  return last.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("");
}
```

This helper reads only the last message, which holds the answer of a completed execution. It returns an empty string when the execution stopped or paused after a tool call, because then the last message is a tool result or a tool call, not an answer.

The other fields of the result:

- `messages` doesn't include your input. Keep it if you want to [continue the conversation](executions.md#continue-a-conversation).
- `usage.metrics` has token counts summed over all model requests, such as `usage.metrics.outputTokens.knownTotal`. A count is `null` when the provider didn't report it; see [Streaming: read token usage](streaming.md#read-token-usage).
- `threadId` and `streamId` identify the conversation and the execution, for example to resume a paused one.
- `reason` says why the execution stopped, for example `"MaxTurns"`, and is `null` when it completed.
- `startedAt` and `endedAt` are ISO timestamps; `endedAt` is `null` while the execution is suspended.
- `interrupt` is the pending question when `status` is `"suspended"`, and `error` describes a failure.
- `output` is the parsed structured output when the call passed an [`outputSchema`](../reference/agent.md#agentcalloptions), and `null` otherwise. See [Structured output](structured-output.md).

Messages can also hold `reasoning` parts from reasoning models, and `image`, `audio` or `file` parts. The [Messages reference](../reference/messages.md) lists them.

## Use an Agent in scripts and request handlers

Create an Agent once, when your module loads, and reuse it for every call. Calls are independent, so one Agent can serve many requests at the same time:

```ts
// ask-handler.ts
import { Agent } from "@beavory/core";
import { OpenAIChat } from "@beavory/openai";

const HTTP_BAD_GATEWAY = 502;

const support = new Agent({
  id: "support",
  model: new OpenAIChat({ apiKey: process.env.OPENAI_API_KEY!, model: process.env.OPENAI_MODEL! }),
  instructions: "You answer questions about orders. Use get_order to check an order.",
  tools: { get_order: getOrder },
  limits: { maxTurns: 6 },
});

export async function handleAsk(request: Request): Promise<Response> {
  const { question } = (await request.json()) as { question: string };
  try {
    const result = await support.generate(question);
    if (result.status !== "completed") {
      console.error(result.status, result.error); // provider failures arrive here; keep details out of the response
      return Response.json({ error: `The agent ${result.status}.` }, { status: HTTP_BAD_GATEWAY });
    }
    return Response.json({ answer: answerText(result) });
  } catch (error) {
    console.error(error); // the execution could not start or be recorded
    return Response.json({ error: "The agent is unavailable." }, { status: HTTP_BAD_GATEWAY });
  }
}
```

- **One Agent per ID.** Only one live Agent with a given `id` can exist in a process; creating a second one throws `RegistrationConflict`. Creating the Agent inside the handler would fail on the second request.
- **Shut down with your server.** A script can end without it. A long-running server should call `await agent.shutdown()` when it stops: it cancels running executions and releases the ID.
- **Nothing is kept between calls.** Each call starts a new conversation. A standalone Agent stores no checkpoints while it runs and keeps nothing after the execution ends. Only an execution that waits for a person is kept: its state is stored in memory when it pauses, and stays until you answer or cancel it. To remember conversations, or to keep paused executions across a restart, use a [Controller with Sessions and storage](controller.md).
- **Limit each request.** A confused model can take many turns, as the `limits` above guard against. To stop work when the client gives up, [cancel the execution](executions.md#cancel-an-execution).

To serve the Agent over HTTP without writing handlers, with streaming, Sessions and a typed client, use the [Server](server/index.md).

## Choose a model

`model` is an instance of a model adapter. `@beavory/openai` provides `OpenAIChat`, which uses the OpenAI Responses API by default:

```ts
import { OpenAIChat } from "@beavory/openai";

const model = new OpenAIChat({
  apiKey: process.env.OPENAI_API_KEY!,
  model: process.env.OPENAI_MODEL!,
  max_output_tokens: 2048,
});
```

- **Other providers with an OpenAI-compatible API**, such as gateways or local servers, use `api: "chat-completions"` with their `baseURL`. Provider options such as `max_output_tokens` or `reasoning` go in the constructor; Beavory adds none of its own. See the [OpenAI integration](../integrations/openai.md).
- **A different model for one call**, such as a cheaper one for short questions, is an option of `generate()` and `stream()`; see [Change the model for one call](executions.md#change-the-model-for-one-call).
- **Model references.** In a [Controller](controller.md), `model` can also be a reference such as `{ providerId: "openai", modelId: "..." }`, resolved by a provider plugin. A standalone Agent needs an instance; a reference without a Controller fails with `MissingProvider`.
- **Tests.** Pass a `MockModel` from `@beavory/core/testing` as your Agent's model; it plays the text and tool calls you script, so tests need no API key; see [Reference: Testing](../reference/testing.md).

Choose a model that is good at tool calling. A model that writes poor tool arguments wastes turns on validation errors.

## Expand your Agent

| Goal | Start here |
| --- | --- |
| Give the Agent functions to call | [Tools](tools.md) |
| Check the per-request `context` your hooks read | [Pass request data to hooks](../plugins/plugins-and-hooks.md#pass-request-data-to-hooks) (`contextSchema`) |
| Show text and tool progress as they happen | [Streaming](streaming.md) |
| Get the answer as typed, validated JSON | [Structured output](structured-output.md) |
| Keep a conversation across messages and restarts | [Sessions and threads](sessions-and-threads.md) |
| Pause for a person's approval, then continue | [Tools: ask the user before continuing](tools.md#ask-the-user-before-continuing) |
| Build instructions from sections, set limits, cancel a run or send it new information | [Control executions](executions.md) |
| Validate what a tool returns | [Tools: check results with an output schema](tools.md#check-results-with-an-output-schema) |
| Give the Agent many tools without filling its context | [Code Mode](../plugins/code-mode.md) |
| Let the Agent read and edit files or run commands | [Workspace tools](../plugins/workspace-tools.md) and [Sandbox](../plugins/sandbox.md) |
| Log, trace, approve or block actions with hooks | [Plugins and hooks](../plugins/plugins-and-hooks.md) |
| Search your documents | [RAG](rag.md) |
| Get a typed decision back, such as a category or a route | [TypeSafe](typesafe.md) |
| Run several steps and Agents in a fixed order | [Graphs](graph.md) |
| Serve the Agent over HTTP | [Server](server/index.md) |
| Test an Agent without a real model | [Reference: Testing](../reference/testing.md) |

Every option and method is in the [Agent reference](../reference/agent.md).
