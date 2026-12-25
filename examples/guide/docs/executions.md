---
title: Control executions
description: Build instructions from sections, continue a conversation, limit how long an execution runs and what "stopped" means, handle failures, change the model for one call, and cancel or send new information to a running execution.
---

# Control executions

Each `generate()` or `stream()` call on an [Agent](agents.md) starts one **execution**: the loop of model requests and tool calls that ends with an answer. This page covers the settings and controls around that loop: the instructions it starts from, how long it may run, which model it uses, how it reports failure, and how other code can cancel it or add information while it runs.

Set defaults when you create the Agent. Override them for one execution in the second argument of `generate()` or `stream()`; the override never changes the Agent.

## Quickstart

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

Run it with `node --env-file=.env review.ts` in a project set up as in [Installation](installation.md).

- The execution gets the ID `review-128`, so code that never saw `run`, such as the timer, can reach it with `reviewer.abort()`.
- The limits merge: this execution may take 10 turns (from the Agent) and 30 tool calls (from the call); the model-attempt limit keeps its default of 64.
- The last line shows how the execution ended. Usually that is `[completed]`. If the model needed more than 10 turns, it is `[stopped] MaxTurns`. If the timer fired first, it is `[cancelled] Took longer than two minutes`.

## When to use each control

| You need | Use |
| --- | --- |
| Instructions that several parts of your code, or plugins, contribute to | [`buildInstruction()` sections](#build-instructions-from-sections) |
| A follow-up question that remembers the first answer | [Pass the earlier messages](#continue-a-conversation), or a [Session](sessions-and-threads.md) |
| A cap on cost and time for a confused model | [Limits](#limit-how-long-a-run-can-go) |
| A Retry button after a provider error, such as a rate limit | [Retry a failed execution](#retry-a-failed-execution) |
| A bigger or cheaper model, or other provider options, for one request | [`model` and `modelOptions`](#change-the-model-for-one-call) |
| A Stop button, a timeout or a closed connection to end the run | [Cancel an execution](#cancel-an-execution) |
| News for the model while it works, such as a webhook result | [Signals](#send-new-information-to-a-running-execution) |

## Build instructions from sections

For a short prompt, pass a string as `instructions`. When different parts of your code, or plugins, add instructions, build named sections instead:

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
- A plugin adds its own section from a `context.prepare` hook, at any position, without editing yours; see [Plugins and hooks](../plugins/plugins-and-hooks.md). A string `instructions` becomes one section with the ID `default` and order 0, so plugins can still place theirs before or after it.
- A Session's Thread can carry its own instructions too. They are merged with the Agent's sections by the same `order` rule; at equal order the Agent's come first.

Put sections that rarely change first and sections that change per request, such as today's date, last. Providers that cache the start of a prompt can then reuse the cached part across requests. `agent.getInstructions()` returns the Agent's sections, before any plugin changes.

## Continue a conversation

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

`first.messages` holds only the messages the execution produced: assistant messages, tool calls and tool results. It doesn't include your input, so add the question yourself, or the model sees an answer with no question. It doesn't include [signals](#send-new-information-to-a-running-execution) either.

Each call still starts a new Thread, the record of one conversation, and nothing is kept after the call returns. If you do this for every message, switch to a [Session](sessions-and-threads.md): it stores the history, queues messages that arrive while the model is still answering, and with [storage](../integrations/storage.md) survives a restart. Message classes and content parts are in the [Messages reference](../reference/messages.md).

## Limit how long a run can go

Limits stop a confused model from looping forever and cap what one execution can cost. Each counts per execution:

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

Limits count turns and calls, not time or tokens. To stop after a period of time, cancel the execution from a timer, as the [quickstart](#quickstart) does. To cap output length per response, use a provider option such as `max_output_tokens` in [`modelOptions`](#change-the-model-for-one-call).

### What "stopped" means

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

## Answer a suspended execution

An execution that waits for a person ends with status `"suspended"` and an `interrupt`: a tool that called `context.suspend()` ([Tools: ask the user](tools.md#ask-the-user-before-continuing)) or a plugin hook that suspended ([Ask a person before a tool runs](../plugins/plugins-and-hooks.md#ask-a-person-before-a-tool-runs)). Answer it with `{ resume: { interrupt, value } }`. The interrupt's type lists each tool with a `responseSchema` by its alias, and each declared plugin interruption by its id, so `switch (interrupt.definitionId)` narrows its `payload` and the `value` it takes:

```ts
const result = await shop.generate("Cancel order 42, and refund it.");
switch (result.interrupt?.definitionId) {
  case "cancel_order":
    console.log(result.interrupt.payload?.question);
    await shop.generate({ resume: { interrupt: result.interrupt, value: true } });
    break;
  case "refund-approval:confirm":
    await shop.generate({ resume: { interrupt: result.interrupt, value: { approved: false } } });
}
```

Passing an answer of another interruption, or an interrupt from storage that has not been narrowed, is a type error. See [Types from your Agent](../reference/agent.md#types-from-your-agent).

## Handle a failed execution

An execution fails when something other than a tool breaks: the model provider returns an error, a plugin throws, or storage is unavailable. Failures inside a tool go to the model instead; see [Tools: handle errors](tools.md#handle-errors). A tool whose outcome became unknown, for example because the execution stopped while it ran, ends the execution with status `"interrupted"` instead; recover it, or in a Session recover or abort it (see [State and checkpoints](state-and-checkpoints.md#recover-after-a-crash)).

How you learn about a failure depends on what failed:

| What failed | `stream()` delivers | `generate()` |
| --- | --- | --- |
| The model provider, such as a rate limit or a network error | `model.error`, then `stream.end` with status `"failed"` and `error` set | Returns `status: "failed"` with `result.error` set (`source: "provider"`, with the provider's error name, such as `RateLimitError`); it does not throw |
| Something else inside the execution, such as a plugin error or an invalid model response | `stream.end` with status `"failed"` and `error` set | Returns `status: "failed"` with `result.error` set; it does not throw |
| A tool was running when the execution stopped, and its outcome is unknown | `stream.end` with status `"interrupted"`, `endedAt: null` and `error` set | Returns `status: "interrupted"`; it does not throw |
| The final answer did not match the call's `outputSchema`, and no `outputRetries`, turn or model attempt is left for a repair turn | `stream.end` with status `"failed"` and `error` set (`InvalidData`, `details.target` `"output"`) | Returns `status: "failed"`; it does not throw. `recover` cannot retry it (`AlreadyTerminal`): send new input |
| Beavory could not start or record the execution, such as `StorageUnavailable` or a lost ownership lease | `stream.error` with `target: "execution"`; no `stream.end` | Throws that error |
| A `signal` that was already aborted, so nothing ran | `stream.error` with `Cancelled`; no `stream.end` | Throws `Cancelled` |
| An invalid option, such as `limits: { maxTurns: 0 }` | Nothing: `stream()` throws before returning | Throws |

`generate()` resolves whenever the execution reached an outcome, and the result is the same object as the last `stream.end` or `stream.suspended` event. It rejects only when nothing ran or the outcome couldn't be recorded. So a robust caller does both:

```ts
try {
  const result = await agent.generate("Summarize yesterday's support tickets.");
  if (result.status !== "completed") {
    console.error(`${result.status}: ${result.error?.code}: ${result.error?.message}`);
  }
} catch (error) {
  console.error("The execution did not run or could not be recorded:", error);
}
```

`result.error` and the event's `error` are an `ErrorInfo`: plain data with `code`, `message`, `source` (`"provider"`, `"plugin"`, `"storage"` and so on) and, for provider errors, provider details such as the HTTP `status`. The codes are in the [Errors reference](../reference/errors.md). An error thrown from a hook that only watches, such as `turn.start` or `tool.end`, is reported as a `diagnostic` event but doesn't fail the execution. Beavory doesn't retry a failed model request by itself; a plugin can retry from a `model.recover` hook, and each attempt counts toward `maxModelAttempts`. To let a person retry, see [Retry a failed execution](#retry-a-failed-execution).

## Retry a failed execution

A failed execution can run again from where it failed, with the same `recover` call that continues an execution after a crash. Its input is not sent again: the Thread already holds it, so a retry adds no second copy of the message. Use it for a "Retry" button after a rate limit (`429`) or a provider outage:

```ts
import { BeavoryClient, BeavoryClientError } from "@beavory/client";

const HTTP_CONFLICT = 409;
const session = new BeavoryClient({ baseURL: "https://agents.example.com" })
  .getAgent("support")
  .sessions.get(sessionId);
let failedStreamId: string | null = null;
retryButton.onclick = async () => {
  if (!failedStreamId) return;
  errorText.textContent = "";
  try {
    await session.recover({ streamId: failedStreamId });
  } catch (error) {
    // The Thread moved on (InvalidTransition) or the execution already ended (AlreadyTerminal): nothing to retry.
    if (!BeavoryClientError.isInstance(error) || error.status !== HTTP_CONFLICT) throw error;
    retryButton.hidden = true;
    errorText.textContent = error.message;
  }
};
for await (const event of await session.state.stream()) {
  const { status, streamId, error } = event.payload.state;
  failedStreamId = status === "failed" ? streamId : null;
  retryButton.hidden = failedStreamId === null;
  if (error) errorText.textContent = error.message;
}
```

The state stream starts with the current state, so the button comes back after a reconnect or a server restart: a restored Session shows a failed execution as `"failed"` with its `streamId` while nothing else ran on the Thread after it (the retry can still be refused, for example with `ResumeIncompatible` when the registered tools or model changed), and as `"idle"` once anything else ran on the Thread.

In your own process, call `session.recover({ streamId })`, or on a Controller-bound Agent without a Session:

```ts
const result = await agent.generate("Summarize yesterday's support tickets.");
if (result.status === "failed") {
  const retried = await agent.generate({ recover: { threadId: result.threadId, streamId: result.streamId } });
  console.log(retried.status);
}
```

- **It continues the same execution.** The `streamId` stays the same. Events run from `stream.resumed` (reason `"recovery"`) to a new `stream.end`, and the stored Stream goes back to `"running"`; its `endedAt`, `reason` and `error` are replaced by the retry's. `usage` counts every model request of the execution, the failed one included.
- **Some events repeat for the same ID.** The execution gets a second `stream.end` for its `streamId`. A turn whose model request failed and is retried gets a second `turn.end` for its `turnId`, without a new `turn.start`, and its stored record goes from `"failed"` to `"completed"`. A turn that failed before its model request, for example in a `context.prepare` hook, keeps its `turnId` too. If nothing was saved in that turn, it starts again with a second `turn.start`; if something was, such as a hook's decision, it continues without one. A turn that had completed stays as it is. The retried Stream's stored `durationMs` is `null`. A UI that keys its rows by ID should update a row on a later end event instead of expecting one end per ID.
- **It starts at the last step the execution saved.** A model request that failed is sent again with the same history. Your retry is the decision: `model.recover` hooks are not asked, so a plugin policy that never resends a request doesn't apply to a manual retry. The hooks since that step run again, and `context.prepare` can still block the request. A decision a hook already returned for this step stays, also with a new `context`, but pass `model` and `model.select` is asked again, for that model; see [Recover after a crash](state-and-checkpoints.md#recover-after-a-crash). Tool calls that already finished don't run again. Tools that were still running are handled as after a crash: see [Recover after a crash](state-and-checkpoints.md#recover-after-a-crash).
- **Limits carry over.** The failed request counted toward `maxModelAttempts`. With `session.recover()` or an Agent's `{ recover }`, pass `limits` to raise a limit and `model` or `modelOptions` to change the model, as for any recover. The HTTP route and the client's `recover()` take the same `model`, `modelOptions`, `context` and `limits`.
- **Only while it is the Thread's latest work.** Once anything else ran on the Thread, such as the next `followUp()`, `recover` rejects with `InvalidTransition`. A plugin that commits Thread plugin state from a `stream.end` handler, with `context.state.commit()`, also moves the Thread on, so the failure can no longer be retried. An execution that completed, stopped or was cancelled rejects with `AlreadyTerminal`; only `"failed"` can be retried.
- **An output failure is final.** An execution that failed because its answer did not match the `outputSchema` (`InvalidData` with `details.target` `"output"`) rejects with `AlreadyTerminal` before anything runs, because a retry would read the same saved answer again: send new input instead.
- **It needs stored Threads.** A Session or a Controller-bound Agent can retry; a standalone Agent throws `RecoveryUnsupported`. With the default in-memory backend a retry works only while the process runs; add a [storage plugin](../integrations/storage.md) to retry after a restart.
- **Nothing retries by itself.** Each retry is your call. For automatic retries, use a `model.recover` hook as above.

## Change the model for one call

The second argument of `generate()` and `stream()` can switch the model or its provider options for that execution only:

```ts
const summary = await agent.generate("Summarize this 40-page report.", {
  model: "another-model-id",
  modelOptions: { max_output_tokens: 1024 },
});
if (summary.status === "failed") console.error(summary.error?.message); // for example, an unknown model ID
```

- **A string `model`** is `"modelId"`, on the same connection: the same endpoint, API key and headers, or `"providerId/modelId"`, which names a provider. The first segment is the provider id; a model id that itself contains `/` is written after it, e.g. `openai/vendor/model`. `OpenAIChat` supports a model ID on its connection; an adapter without `withModel()` throws `UnsupportedModelSelection`. Another provider needs a [Controller](controller.md) that registers it; a standalone Agent throws `InvalidConfiguration`, naming the provider it read.
- **A model instance**, such as another `OpenAIChat`, uses its own connection, so it can point at a different endpoint or account.
- **`modelOptions`** are provider options, typed by the selected model: an adapter's own options, or for a `"providerId/modelId"` string the provider's [`ModelOptionsMap`](../reference/model-provider.md#modeloptionsmap) entry (`@beavory/openai` declares `openai`); a bare model ID or an undeclared provider takes any JSON. For example `max_output_tokens` or `reasoning` for the OpenAI Responses API, `max_completion_tokens` for Chat Completions. They are merged over the options you gave the model's constructor, top-level key by key. A nested object such as `reasoning` replaces the constructor's value whole; nothing is deep-merged. A key set to `undefined` is ignored, so it can't remove a constructor option.

`agent.getModel()` keeps returning the Agent's default. In a [Controller](controller.md), a `model` can also be a reference such as `{ providerId: "openai", modelId: "..." }` that the Controller's providers resolve.

## Name an execution

Every execution has an ID, called the stream ID in the API. Pass your own with `id` when other code needs to reach the execution, for example a cancel button or a webhook:

```ts
const run = agent.stream("Review this repository.", { id: "review-42" });
console.log(run.id); // "review-42"
```

Without `id`, Beavory generates one, available as `run.id` as soon as `stream()` returns and as `result.streamId` from `generate()`. An ID must not be in use by another execution of the same Agent, or the call throws `RegistrationConflict`; use something unique per request, such as your own job ID. `run.threadId` and `result.threadId` identify the conversation the execution belongs to.

## Cancel an execution

Cancel from anywhere that knows the execution's ID:

```ts
await agent.abort("review-42", { reason: "User pressed Stop" });
```

The execution stops at once: a model response being written is cut off, and tools that haven't started never run. The stream emits `stream.cancel`, then `stream.end` with status `"cancelled"` and your `reason` (default `"Cancelled"`), and `generate()` returns that status instead of throwing. The `await` resolves once the cancellation is committed: the stored execution already shows `cancelled`, or `completed` if the run finished first. It rejects with the error when the end could not be stored, such as `StorageUnavailable`, or `OwnershipLost` when another process took the Thread over. Called from a hook of the same execution, or while one of its awaited hooks is running, it resolves once the cancel is accepted instead, because the execution cannot end until that hook returns. Handlers of per-delta events count: with a plugin that does I/O on `text.delta` or `reasoning.delta`, such as a logging or tracing plugin, an abort during model streaming often resolves before the commit. When several aborts reach one execution, through any of the ways below, the first one's reason is recorded.

`agent.abort()` throws `AlreadyTerminal` for an execution that already ended (completed, stopped, failed or cancelled), when a Controller stored it, and `StreamNotFound` when this Agent has no execution with that ID; over HTTP these are 409 and 404, as for a graph run. With a Controller it also ends an execution that only storage holds: one that ended `"interrupted"`, or one that waits or was cut off in a process that is gone. It does not need to be recovered first, and its tools and plugins need not be registered any more. While another process still runs the execution, or for up to 30 seconds after that process crashed, it rejects with `OwnerActive` (409) and changes nothing. It also cancels an execution that is [waiting for a person](tools.md#ask-the-user-before-continuing), which is the way to give up on an unanswered question. Resuming it afterwards fails: without a Controller, `agent.stream({ resume })` throws `ThreadNotFound` because the Agent no longer holds the execution; with a Controller, its stream emits `stream.error` with `AlreadyResumed` because the question was closed. A resume sent while the execution is being cancelled is refused too, and its tool does not run. Executions that a Session started belong to the Session: cancel them with `session.abort()`.

You can also cancel from the handle with `run.abort(reason)`, or pass an `AbortSignal` as `signal` in the options to tie the execution to something else, such as an HTTP request:

```ts
const draft = await agent.generate("Draft a reply to this email.", { signal: request.signal });
if (draft.status === "cancelled") return; // the request was closed
```

A `signal` that is already aborted when you call `generate()` starts nothing: the call rejects with `Cancelled`.

A `signal` stops only what is running. Once the execution stores a question [for a person](tools.md#ask-the-user-before-continuing), the signal of the call does nothing, with or without a Controller and in a Session too, so a timeout such as `AbortSignal.timeout(30_000)` never takes the question away from the person who still has to answer. To give up on a question, call `agent.abort()`, or `session.abort()` in a Session. The answer takes its own `signal`, which counts for the resumed run; the first call's does not come back.

The handle can also cancel a waiting execution: `run.abort(reason)` works like `agent.abort()` until the execution is resumed. Then the handle that `stream({ resume })` returned takes over, and the old one does nothing.

Leaving a `for await` loop early does not cancel anything: it only stops your reading, and the execution keeps running and spending tokens. Call `abort()` when you mean to stop it.

### What happens to a running tool

When you cancel while a tool is running, the tool's `context.signal` fires with your reason. When the Controller is disposed or the Agent shuts down instead, `context.signal.reason` is a `BeavoryError` with the code `Cancelled`. Beavory stops waiting for the tool at once, but it can't stop your code: a tool that ignores the signal keeps running in the background and its side effects still happen. Pass the signal to every request your tools make.

The call is then recorded as `"interrupted"`, and its result in the history is `Tool execution was interrupted. Its effects may already have been applied.` A later turn, or a continued conversation, then knows the outcome is uncertain. Calls in the same turn that hadn't started get `Execution cancelled`.

`agent.abort()`, `run.abort()` and the `signal` option all end the same way, with or without a running tool: `stream.end` has status `"cancelled"` and your reason, and `generate()` resolves instead of throwing. A `signal` aborted without a nonempty string reason, such as with an `Error`, and an abort with an empty `reason` record `"Cancelled"` (exported as `DEFAULT_CANCEL_REASON`), in process and over HTTP; a cancelled graph run uses the same rule. A reason that cannot be stored, because it holds U+0000 or a lone surrogate, makes `agent.abort()` and `session.abort()` reject with `InvalidData` before anything stops. Over HTTP, an abort with such a reason is a 400, also for a graph run. `run.abort()` and a `signal`, a graph run's too, cannot refuse one: they cancel and record `"Cancelled"`.

## Send new information to a running execution

A **signal** adds a user message to an execution that is already running, for example when a webhook reports that CI has finished while the agent is still working:

```ts
await agent.sendSignal({
  streamId: "review-42",
  content: "The CI checks have passed.",
  tagName: "notification",
  attributes: { source: "ci" },
});
```

The model sees the signal before its next request. If a tool is running, that is after the tool finishes. With `tagName`, the content is wrapped in an XML element, which helps the model tell your notices apart from what the user typed:

```text
<notification source="ci">
The CI checks have passed.
</notification>
```

- The `await` confirms Beavory accepted the message, not that the model has read or answered it.
- A signal accepted before the execution finishes is never dropped. If the model has already given its final answer, the execution takes another turn so the model can respond to the signal.
- After the execution has ended, `sendSignal()` throws `StreamNotFound`. Start a new execution, or use a Session, which queues new messages for you.
- Signals become part of the conversation that the model sees, but not of `result.messages`. With `persist: false`, the model still sees the message for the rest of the execution, but it is not saved in the Thread's history.
- In a Session, target the conversation with `threadId` instead of `streamId`; the Session must be open.

All options are in the [Agent reference: sendSignal()](../reference/agent.md#sendsignal).

## Pass request data to plugins

Two more options carry your application's data into the execution:

- `context` is a JSON object that every plugin hook receives with the execution, for example the user's plan or a request ID for logging. The model never sees it. Every checkpoint of the execution stores it, so do not put secrets in it. After a [resume](tools.md#ask-the-user-before-continuing) or a recover, hooks receive the same `context`, or the new one if you pass it to that call; see [State and checkpoints](state-and-checkpoints.md#what-a-checkpoint-holds-while-an-answer-runs).
- `scope` is a set of key-value pairs saved with the new Thread, such as `{ tenantId: "acme" }`. Later queries, `abort()` and `sendSignal()` calls can pass a `scope` and only reach Threads that match it.

```ts
const answer = await agent.generate("What does my plan include?", {
  context: { plan: "pro", requestId: "req-981" },
  scope: { tenantId: "acme" },
});
console.log(answer.status);
```

## Choosing how to cancel

| Method | Reaches the execution from | While a tool runs | Keeps your reason |
| --- | --- | --- | --- |
| `agent.abort(id, { reason })` | Anywhere in the process that knows the ID; with storage, also another process once the execution waits or its process is gone | Ends `"cancelled"`; the call is marked interrupted | Yes |
| `run.abort(reason)` | Code that holds the `stream()` handle | Ends `"cancelled"`; the call is marked interrupted | Yes |
| `signal` option | Whatever owns the `AbortController`, such as a request; only while the execution runs, not while it waits for a person | Ends `"cancelled"`; the call is marked interrupted | Yes, when the reason is a string |
| `session.abort()` | The Session, for executions it started | See the [Session reference](../reference/session.md#abort) | |
| Leaving the `for await` loop | Nothing; the execution keeps running | | |

## Next

| Goal | Start here |
| --- | --- |
| Let a Session keep the history and queue new messages | [Sessions and threads](sessions-and-threads.md) |
| Watch an execution's events as they happen | [Streaming](streaming.md) |
| Pause for a person, then continue | [Tools: ask the user before continuing](tools.md#ask-the-user-before-continuing) |
| Resume an execution after a restart | [State and checkpoints](state-and-checkpoints.md) |
| See every option and method | [Reference: Agent](../reference/agent.md) |
