---
title: Agents overview
description: "What an Agent is, how a run works, and every option: instructions, model, limits and request data."
---
# Agents overview

An Agent uses a model and your tools to finish an open-ended task. You give it a goal; it decides which tools to call, reads their results, and keeps going until the model gives a final answer or a limit stops it. Each of these runs is an **execution**.

An Agent runs on its own. It needs no server, database or setup step, so you can call it from a script, a CLI command or a request handler. When you need conversations that last, storage or plugins, you add them around the same Agent.

## Quickstart

A tool is a typed function the model can call. This agent answers with a tool that looks up an order:

```ts
// agent.ts
import { Agent } from "@beavory/core";
import { createTool } from "@beavory/core/tool";
import { OpenAIChat } from "@beavory/openai";
import { z } from "zod";

const getOrder = createTool({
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
console.log(result.text); // "Order 42 has shipped and should arrive on Friday."
```

Run it with `node --env-file=.env agent.ts` in a project set up as in [Installation](../installation.md).

When `generate()` runs, Beavory sends the model your instructions, the question and a description of `get_order`. The model can't look the order up itself, so it answers with a request to call `get_order` with `{ "orderId": "42" }`. Beavory checks those arguments against `inputSchema`, runs `execute`, and sends the model the result. Now the model has what it needs and answers in text. A response without tool calls ends the execution, and `generate()` returns.

- `result.text` is the answer, `result.tools` lists the tool runs, and `result.messages` holds every message the execution produced. See [Read the output](#read-the-output).
- `result.status` says how the execution ended: `"completed"` here. See [How an execution runs](#how-an-execution-runs) for the others.
- The model sees each tool under its key in `tools` (here `get_order`), with its `description` and `inputSchema`. Arguments that don't match the schema go back to the model as an error, so it can try again. See [Tools](tools.md).

## When to use an Agent

Use an Agent when the steps aren't known in advance: the model decides what to call and when it is done.

| You need | Use |
| --- | --- |
| One question in, one answer out: a script, a CLI command, one request in your handler | The Agent directly, as above |
| A conversation that remembers earlier messages, storage that survives a restart, plugins | The same Agent inside a [Controller with Sessions](../controller.md) |
| Fixed steps you decide in code, such as research, then summarize, then wait for approval | A [Graph](../graph/index.md) whose steps call Agents |
| One typed decision, such as a category or a yes/no | [TypeSafe](../typesafe/index.md) |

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
| `"stopped"` | A [limit](#limit-how-long-a-run-can-go) was reached, by default 32 turns, 64 model requests or 128 tool calls, or a plugin stopped it | The work so far; `messages` may end without an answer |
| `"suspended"` | A tool is [waiting for a person](suspend-and-resume.md#ask-from-a-tool) | `result.interrupt` holds the question; answer it with `agent.generate({ resume: { interrupt, value } })` |
| `"cancelled"` | Someone [cancelled](signals.md#cancel-an-execution) the execution | The work done before the cancel |
| `"failed"` | The model provider failed (for example a rate limit), a plugin failed, or the model sent an invalid response | `result.error` describes it |
| `"interrupted"` | The execution stopped while a tool was running, and whether the tool's action happened is unknown | `result.error` describes it; [recover](errors-and-retries.md#recover-after-a-crash) the execution |

`generate()` returns in all of these cases, including provider failures, so always check `result.status` before you use the answer. It throws only when nothing ran or the outcome couldn't be recorded: an invalid option, a `signal` that was already aborted, or Beavory unable to start or record the execution (for example `StorageUnavailable`). [Handle a failed execution](errors-and-retries.md#handle-a-failed-execution) shows how to handle both.

A tool that throws does not fail the execution. The model receives the error message as the tool's result and can try something else or explain the problem to the user; see [Handle errors](tools.md#handle-errors).

Each `generate()` or `stream()` call starts a new conversation. The model doesn't see earlier calls unless you pass their messages in, or use a [Session](../sessions/index.md), which keeps the history for you. See [Continue a conversation](#continue-a-conversation).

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

## Instructions

`instructions` is the system prompt: the text the model reads before every request. Start with a string. Move to named sections when several parts of your code, or plugins, add to it.

### Write instructions

Say who the Agent is, what it should and shouldn't do, and how to use its tools:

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

When several parts of your code, or plugins, contribute to the prompt, build it from ordered sections with `buildInstruction()`. Putting stable sections first also lets providers cache the start of the prompt. See [Build instructions from sections](#build-instructions-from-sections).

### Build instructions from sections

When different parts of your code, or plugins, add to the prompt, build it from named sections:

```ts
import { Agent, buildInstruction } from "@beavory/core";

const agent = new Agent({
  id: "support",
  model,
  instructions: buildInstruction([
    { id: "role", order: 0, content: "You answer billing questions for Acme Cloud." },
    { id: "policy", order: 10, content: "Never promise a refund. Offer to open a ticket instead." },
    { id: "style", order: 20, content: "Explain unfamiliar terms simply." },
  ]),
});
```

- Sections are sorted by `order`, lowest first; an omitted `order` counts as 0, and section IDs break ties. The array order doesn't matter.
- Section IDs must be unique, `content` must be a string and `order` a finite number; otherwise `buildInstruction()` throws `InvalidConfiguration`.
- The provider receives one text. `@beavory/openai` joins the sections with a blank line between them, as the Responses API `instructions` or one leading system message for Chat Completions. IDs and orders are never sent.
- A plugin adds its own section from a `context.prepare` hook, at any position, without editing yours; see [Plugins and hooks](../../plugins/plugins-and-hooks/index.md). A string `instructions` becomes one section with the ID `default` and order 0, so plugins can still place theirs before or after it.
- A Session's Thread can carry its own instructions too. They are merged with the Agent's sections by the same `order` rule; at equal order the Agent's come first.

Put sections that rarely change first and sections that change per request, such as today's date, last. Providers that cache the start of a prompt can then reuse the cached part across requests. `agent.getInstructions()` returns the Agent's sections, before any plugin changes.

## Models

An Agent sends its requests to one model by default. You choose it when you create the Agent, and any call can use another one.

### Choose a model

`model` is an instance of a model adapter. `@beavory/openai` provides `OpenAIChat`, which uses the OpenAI Responses API by default:

```ts
import { OpenAIChat } from "@beavory/openai";

const model = new OpenAIChat({
  apiKey: process.env.OPENAI_API_KEY!,
  model: process.env.OPENAI_MODEL!,
  max_output_tokens: 2048,
});
```

- **Other providers with an OpenAI-compatible API**, such as gateways or local servers, use `api: "chat-completions"` with their `baseURL`. Provider options such as `max_output_tokens` or `reasoning` go in the constructor; Beavory adds none of its own. See the [OpenAI integration](../../integrations/openai.md).
- **A different model for one call**, such as a cheaper one for short questions, is an option of `generate()` and `stream()`; see [Change the model for one call](#change-the-model-for-one-call).
- **Model references.** In a [Controller](../controller.md), `model` can also be a reference such as `{ providerId: "openai", modelId: "..." }`, resolved by a provider plugin. A standalone Agent needs an instance; a reference without a Controller fails with `MissingProvider`.
- **Tests.** Pass a `MockModel` from `@beavory/core/testing` as your Agent's model; it plays the text and tool calls you script, so tests need no API key; see [Reference: Testing](../../reference/testing.md).

Choose a model that is good at tool calling. A model that writes poor tool arguments wastes turns on validation errors.

### Change the model for one call

The second argument of `generate()` and `stream()` can switch the model or its provider options for that execution only:

```ts
const summary = await agent.generate("Summarize this 40-page report.", {
  model: "another-model-id",
  modelOptions: { max_output_tokens: 1024 },
});
if (summary.status === "failed") console.error(summary.error?.message); // for example, an unknown model ID
```

- **A string `model`** is `"modelId"`, on the same connection: the same endpoint, API key and headers, or `"providerId/modelId"`, which names a provider. The first segment is the provider id; a model id that itself contains `/` is written after it, e.g. `openai/vendor/model`. `OpenAIChat` supports a model ID on its connection; an adapter without `withModel()` throws `UnsupportedModelSelection`. Another provider needs a [Controller](../controller.md) that registers it; a standalone Agent throws `InvalidConfiguration`, naming the provider it read.
- **A model instance**, such as another `OpenAIChat`, uses its own connection, so it can point at a different endpoint or account.
- **`modelOptions`** are provider options, typed by the selected model: an adapter's own options, or for a `"providerId/modelId"` string the provider's [`ModelOptionsMap`](../../reference/model-provider.md#modeloptionsmap) entry (`@beavory/openai` declares `openai`); a bare model ID or an undeclared provider takes any JSON. For example `max_output_tokens` or `reasoning` for the OpenAI Responses API, `max_completion_tokens` for Chat Completions. They are merged over the options you gave the model's constructor, top-level key by key. A nested object such as `reasoning` replaces the constructor's value whole; nothing is deep-merged. A key set to `undefined` is ignored, so it can't remove a constructor option.

`agent.getModel()` keeps returning the Agent's default. In a [Controller](../controller.md), a `model` can also be a reference such as `{ providerId: "openai", modelId: "..." }` that the Controller's providers resolve.

## Limits

A model decides by itself how many steps it takes, so a confused one can loop and spend money. Every Agent has limits that stop it. You can change them for the Agent or for one call.

### Set the limits

This script reviews a pull request with a tighter limit than the Agent's default, gives up after two minutes, and prints how the execution ended:

```ts
// review.ts
import { Agent, stream, text } from "@beavory/core";
import { OpenAIChat } from "@beavory/openai";

const REVIEW_TIMEOUT_MS = 120_000;

const reviewer = new Agent({
  id: "reviewer",
  model: new OpenAIChat({ apiKey: process.env.OPENAI_API_KEY!, model: process.env.OPENAI_MODEL! }),
  instructions: "You review pull requests. List bugs first, then style problems.",
  limits: { maxTurns: 10 },
});

const run = reviewer.stream("Review this change: rename getUser() to findUser().", {
  id: "review-128",
  limits: { maxToolCalls: 30 },
});
const timer = setTimeout(
  () => void reviewer.abort("review-128", { reason: "Took longer than two minutes" }),
  REVIEW_TIMEOUT_MS,
);

try {
  for await (const event of run) {
    if (event.type === text.delta) process.stdout.write(event.payload.delta);
    if (event.type === stream.error) throw new Error(event.payload.error.message);
    if (event.type === stream.end) console.log(`\n[${event.payload.status}] ${event.payload.reason ?? ""}`);
  }
} finally {
  clearTimeout(timer);
}
```

Run it with `node --env-file=.env review.ts` in a project set up as in [Installation](../installation.md).

- The execution gets the ID `review-128`, so code that never saw `run`, such as the timer, can reach it with `reviewer.abort()`.
- The limits merge: this execution may take 10 turns (from the Agent) and 30 tool calls (from the call); the model-attempt limit keeps its default of 64.
- The last line shows how the execution ended. Usually that is `[completed]`. If the model needed more than 10 turns, it is `[stopped] MaxTurns`. If the timer fired first, it is `[cancelled] Took longer than two minutes`.

### Limit how long a run can go

Each limit counts per execution:

| Limit | Counts | Default |
| --- | --- | --- |
| `maxTurns` | Turns. A **turn** is one model response plus the tools it asked for. | 32 |
| `maxModelAttempts` | Model requests, including retries after a failed request and model calls a tool makes through `context.models` | 64 |
| `maxToolCalls` | Tool calls that ran | 128 |
| `outputRetries` | Repair turns after a final answer fails the call's `outputSchema`; `0` turns repair off | 1 |

```ts
const agent = new Agent({
  id: "researcher",
  model,
  limits: { maxTurns: 8, maxToolCalls: 20 },
});

// Tighter limits for one call only:
const quick = await agent.generate("Quick question.", { limits: { maxTurns: 2 } });
console.log(quick.status); // "stopped" if two turns were not enough
```

Per-call limits are merged over the Agent's, key by key, and may be higher or lower. Each value must be a positive integer; anything else throws `InvalidConfiguration` before the execution starts. `agent.getLimits()` returns the Agent's limits including defaults.

Limits count turns and calls, not time or tokens. To stop after a period of time, cancel the execution from a timer, as the [example](#set-the-limits) does. To cap output length per response, use a provider option such as `max_output_tokens` in [`modelOptions`](#change-the-model-for-one-call).

#### What "stopped" means

When an execution reaches a limit, it ends with status `"stopped"` instead of `"completed"`. `generate()` returns normally, so check the status before you trust the answer:

```ts
const result = await agent.generate("Compare our three pricing plans.", { limits: { maxTurns: 4 } });
if (result.status === "stopped") {
  // The model ran out of turns. The last message may be a tool result, not an answer.
}
```

- The execution stops at a boundary: before the next turn (`maxTurns`), before the next model request (`maxModelAttempts`) or before the next tool call (`maxToolCalls`). Work already done is kept. With `maxTurns: 1` and a tool call, `messages` ends with the tool's result and holds no answer at all.
- Tool calls the model asked for that never ran get the result `Execution stopped`, so the history stays valid if you continue the conversation.
- The `stream.end` event says why in `reason`: `"MaxTurns"`, `"MaxModelAttempts"` or `"MaxToolCalls"`. A plugin can also stop an execution, with `ToolDecision.stop(reason)` or `TurnDecision.stop(reason)`; then `reason` is the plugin's. The `generate()` result carries the same `reason`.

## Request data

Tools and hooks often need to know who is asking. Pass that data with the call instead of writing it in the prompt: the model never sees it and cannot change it.

### Pass request data to plugins

Two call options carry your application's data into the execution:

- `context` is a JSON object that every plugin hook receives with the execution, for example the user's plan or a request ID for logging. The model never sees it. Every checkpoint of the execution stores it, so do not put secrets in it. After a [resume](suspend-and-resume.md#ask-from-a-tool) or a recover, hooks receive the same `context`, or the new one if you pass it to that call; see [State and checkpoints](../storage.md#what-a-checkpoint-holds-while-an-answer-runs).
- `scope` is a set of key-value pairs saved with the new Thread, such as `{ tenantId: "acme" }`. Later queries, `abort()` and `sendSignal()` calls can pass a `scope` and only reach Threads that match it.

```ts
const answer = await agent.generate("What does my plan include?", {
  context: { plan: "pro", requestId: "req-981" },
  scope: { tenantId: "acme" },
});
console.log(answer.status);
```

### Read request data in a tool

Give the tool a `contextSchema` to read the `context` passed to `generate()`. The tool receives only the part its schema keeps, as `context.context`:

```ts
createTool({
  name: "list_orders",
  description: "List the tenant's orders",
  inputSchema: z.object({}),
  contextSchema: z.object({ tenantId: z.string() }),
  execute: (_input, { context }) => listOrders(context.tenantId),
});
```

If the context does not satisfy a tool's `contextSchema`, `generate()` rejects with `InvalidData` before any model call. This covers tools plugins register too. See the [createTool reference](../../reference/create-tool.md).

## Results and messages

Every run returns the same result object, whether you wait for it with `generate()` or read it from the last event of `stream()`.

### Read the output

`result.text` is the answer: the text of the last assistant message. `result.tools` lists what the Agent did to get there, one entry per tool run, in the order the model called them:

```ts
const result = await support.generate("Where is order 42?");
if (result.status !== "completed") throw new Error(result.error?.message ?? result.status);

for (const tool of result.tools)
  console.log(tool.toolName, tool.arguments, tool.status, tool.output);
// get_order { orderId: "42" } succeeded { orderId: "42", status: "shipped", eta: "Friday" }

console.log(result.text); // "Order 42 has shipped and should arrive on Friday."
```

Check `status` before you use `text` as an answer. An execution that stopped or paused at a tool call has only what the model wrote next to that call, often `""`.

Each entry of `tools` has these fields:

- `id` identifies the run; tool events call it `toolExecutionId`. `toolCallId` is the ID the model gave the call.
- `toolName` and `arguments` say what the model called.
- `status` is `"succeeded"`, `"failed"`, `"denied"` (a hook refused it), `"suspended"` (it waits for a person), `"cancelled"` or `"interrupted"` (it is not known whether it finished).
- `output` is the value the tool returned, typed by `toolName` when the tool has an `outputSchema`. `result` is the message the model reads. `error` describes a failure.

An execution you resume keeps its tool runs: the final result lists those from before the pause too, with the same IDs.

`result.messages` is the full record, in the order the execution produced it. Each message has a `role` and a `content` array of parts:

```ts
// [
//   { role: "assistant", content: [{ type: "tool-call", toolCallId: "call_1", toolName: "get_order", arguments: { orderId: "42" } }] },
//   { role: "tool", toolCallId: "call_1", content: [{ type: "data", data: { orderId: "42", status: "shipped", eta: "Friday" } }] },
//   { role: "assistant", content: [{ type: "text", text: "Order 42 has shipped and should arrive on Friday." }] },
// ]
```

Read it when you need more than the answer, for example a note the model wrote before a tool call, or to [continue the conversation](#continue-a-conversation).

The other fields of the result:

- `messages` doesn't include your input. Keep it if you want to [continue the conversation](#continue-a-conversation).
- `usage.metrics` has token counts summed over all model requests, such as `usage.metrics.outputTokens.knownTotal`. A count is `null` when the provider didn't report it; see [Read token usage](streaming.md#read-token-usage).
- `threadId` and `streamId` identify the conversation and the execution, for example to resume a paused one.
- `reason` says why the execution stopped, for example `"MaxTurns"`, and is `null` when it completed.
- `startedAt` and `endedAt` are ISO timestamps; `endedAt` is `null` while the execution is suspended.
- `interrupt` is the pending question when `status` is `"suspended"`, and `error` describes a failure.
- `output` is the parsed structured output when the call passed an [`outputSchema`](../../reference/agent.md#agentcalloptions), and `null` otherwise. See [Structured output](structured-output.md).

Messages can also hold `reasoning` parts from reasoning models, and `image`, `audio` or `file` parts. The [Messages reference](../../reference/messages.md) lists them.

### Continue a conversation

Every `generate()` and `stream()` call starts a new conversation with no memory of earlier calls. To continue, pass the earlier messages with the new one:

```ts
import { HumanMessage } from "@beavory/core";

const question = new HumanMessage("Name one planet.");
const first = await agent.generate(question);
if (first.status !== "completed") throw new Error(`First answer ${first.status}`);
const next = await agent.generate([
  question,
  ...first.messages,
  new HumanMessage("How far is it from the Sun?"),
]);
console.log(next.status);
```

`first.messages` holds only the messages the execution produced: assistant messages, tool calls and tool results. It doesn't include your input, so add the question yourself, or the model sees an answer with no question. It doesn't include [signals](signals.md#send-a-signal) either.

Each call still starts a new Thread, the record of one conversation, and nothing is kept after the call returns. If you do this for every message, switch to a [Session](../sessions/index.md): it stores the history, queues messages that arrive while the model is still answering, and with [storage](../../integrations/storage.md) survives a restart. Message classes and content parts are in the [Messages reference](../../reference/messages.md).

## Scripts and request handlers

An Agent is an ordinary object, so you can call it from any code: a script, a job or a route of the web framework you already use.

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
    return Response.json({ answer: result.text });
  } catch (error) {
    console.error(error); // the execution could not start or be recorded
    return Response.json({ error: "The agent is unavailable." }, { status: HTTP_BAD_GATEWAY });
  }
}
```

- **One Agent per ID.** Only one live Agent with a given `id` can exist in a process; creating a second one throws `RegistrationConflict`. Creating the Agent inside the handler would fail on the second request.
- **Shut down with your server.** A script can end without it. A long-running server should call `await agent.shutdown()` when it stops: it cancels running executions and releases the ID.
- **Nothing is kept between calls.** Each call starts a new conversation. A standalone Agent stores no checkpoints while it runs and keeps nothing after the execution ends. Only an execution that waits for a person is kept: its state is stored in memory when it pauses, and stays until you answer or cancel it. To remember conversations, or to keep paused executions across a restart, use a [Controller with Sessions and storage](../controller.md).
- **Limit each request.** A confused model can take many turns, as the `limits` above guard against. To stop work when the client gives up, [cancel the execution](signals.md#cancel-an-execution).

To serve the Agent over HTTP without writing handlers, with streaming, Sessions and a typed client, use the [Server](../server/index.md).

## In this section

| Page | What it covers |
| --- | --- |
| [Streaming](streaming.md) | Show text, tool calls and progress while the Agent works, from events or from snapshots. |
| [Structured output](structured-output.md) | Get a typed, validated JSON answer by passing a Zod schema to one call. |
| [Tools](tools.md) | Give an Agent functions to call: schemas, results, errors, parallel calls, progress, hooks and recovery. |
| [Suspend and resume](suspend-and-resume.md) | Pause a run to ask a person, then continue it with the answer. |
| [Signals and cancel](signals.md) | Give a running Agent new information, or stop it. |
| [Errors and recovery](errors-and-retries.md) | Know what a failed run returns, retry it, and continue a run after a crash. |

## Expand your Agent

| Goal | Start here |
| --- | --- |
| Check the per-request `context` your hooks read | [Pass request data to hooks](../../plugins/plugins-and-hooks/hooks.md#pass-request-data-to-hooks) (`contextSchema`) |
| Keep a conversation across messages and restarts | [Sessions](../sessions/index.md) |
| Give the Agent many tools without filling its context | [Code Mode](../../plugins/code-mode/index.md) |
| Let the Agent read and edit files or run commands | [Workspace tools](../../plugins/workspace-tools/index.md) and [Sandbox](../../plugins/sandbox.md) |
| Log, trace, approve or block actions with hooks | [Plugins and hooks](../../plugins/plugins-and-hooks/index.md) |
| Search your documents | [RAG](../rag/index.md) |
| Get a typed decision back, such as a category or a route | [TypeSafe](../typesafe/index.md) |
| Run several steps and Agents in a fixed order | [Graphs](../graph/index.md) |
| Serve the Agent over HTTP | [Server](../server/index.md) |
| Test an Agent without a real model | [Reference: Testing](../../reference/testing.md) |

Every option and method is in the [Agent reference](../../reference/agent.md).
