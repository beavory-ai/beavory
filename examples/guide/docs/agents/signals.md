---
title: Signals and cancel
description: "Give a running Agent new information, or stop it."
---
# Signals and cancel

A run can take minutes, and things change meanwhile. Send the Agent a signal when it should know something new, or cancel the run when nobody needs the answer any more.

## Send a signal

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

All options are in the [Agent reference: sendSignal()](../../reference/agent.md#sendsignal).

## Cancel a run

Cancel a run when nobody needs its answer any more: the user pressed Stop, a request was closed, or it took too long. To cancel from elsewhere in your code, give the run an ID first.

### Name an execution

Every execution has an ID, called the stream ID in the API. Pass your own with `id` when other code needs to reach the execution, for example a cancel button or a webhook:

```ts
const run = agent.stream("Review this repository.", { id: "review-42" });
console.log(run.id); // "review-42"
```

Without `id`, Beavory generates one, available as `run.id` as soon as `stream()` returns and as `result.streamId` from `generate()`. An ID must not be in use by another execution of the same Agent, or the call throws `RegistrationConflict`; use something unique per request, such as your own job ID. `run.threadId` and `result.threadId` identify the conversation the execution belongs to.

### Cancel an execution

Cancel from anywhere that knows the execution's ID:

```ts
await agent.abort("review-42", { reason: "User pressed Stop" });
```

The execution stops at once: a model response being written is cut off, and tools that haven't started never run. The stream emits `stream.cancel`, then `stream.end` with status `"cancelled"` and your `reason` (default `"Cancelled"`), and `generate()` returns that status instead of throwing. The `await` resolves once the cancellation is committed: the stored execution already shows `cancelled`, or `completed` if the run finished first. It rejects with the error when the end could not be stored, such as `StorageUnavailable`, or `OwnershipLost` when another process took the Thread over. Called from a hook of the same execution, or while one of its awaited hooks is running, it resolves once the cancel is accepted instead, because the execution cannot end until that hook returns. Handlers of per-delta events count: with a plugin that does I/O on `text.delta` or `reasoning.delta`, such as a logging or tracing plugin, an abort during model streaming often resolves before the commit. When several aborts reach one execution, through any of the ways below, the first one's reason is recorded.

`agent.abort()` throws `AlreadyTerminal` for an execution that already ended (completed, stopped, failed or cancelled), when a Controller stored it, and `StreamNotFound` when this Agent has no execution with that ID; over HTTP these are 409 and 404, as for a graph run. With a Controller it also ends an execution that only storage holds: one that ended `"interrupted"`, or one that waits or was cut off in a process that is gone. It does not need to be recovered first, and its tools and plugins need not be registered any more. While another process still runs the execution, or for up to 30 seconds after that process crashed, it rejects with `OwnerActive` (409) and changes nothing. It also cancels an execution that is [waiting for a person](suspend-and-resume.md#ask-from-a-tool), which is the way to give up on an unanswered question. Resuming it afterwards fails: without a Controller, `agent.stream({ resume })` throws `ThreadNotFound` because the Agent no longer holds the execution; with a Controller, its stream emits `stream.error` with `AlreadyResumed` because the question was closed. A resume sent while the execution is being cancelled is refused too, and its tool does not run. Executions that a Session started belong to the Session: cancel them with `session.abort()`.

You can also cancel from the handle with `run.abort(reason)`, or pass an `AbortSignal` as `signal` in the options to tie the execution to something else, such as an HTTP request:

```ts
const draft = await agent.generate("Draft a reply to this email.", { signal: request.signal });
if (draft.status === "cancelled") return; // the request was closed
```

A `signal` that is already aborted when you call `generate()` starts nothing: the call rejects with `Cancelled`.

A `signal` stops only what is running. Once the execution stores a question [for a person](suspend-and-resume.md#ask-from-a-tool), the signal of the call does nothing, with or without a Controller and in a Session too, so a timeout such as `AbortSignal.timeout(30_000)` never takes the question away from the person who still has to answer. To give up on a question, call `agent.abort()`, or `session.abort()` in a Session. The answer takes its own `signal`, which counts for the resumed run; the first call's does not come back.

The handle can also cancel a waiting execution: `run.abort(reason)` works like `agent.abort()` until the execution is resumed. Then the handle that `stream({ resume })` returned takes over, and the old one does nothing.

Leaving a `for await` loop early does not cancel anything: it only stops your reading, and the execution keeps running and spending tokens. Call `abort()` when you mean to stop it.

#### What happens to a running tool

When you cancel while a tool is running, the tool's `context.signal` fires with your reason. When the Controller is disposed or the Agent shuts down instead, `context.signal.reason` is a `BeavoryError` with the code `Cancelled`. Beavory stops waiting for the tool at once, but it can't stop your code: a tool that ignores the signal keeps running in the background and its side effects still happen. Pass the signal to every request your tools make.

The call is then recorded as `"interrupted"`, and its result in the history is `Tool execution was interrupted. Its effects may already have been applied.` A later turn, or a continued conversation, then knows the outcome is uncertain. Calls in the same turn that hadn't started get `Execution cancelled`.

`agent.abort()`, `run.abort()` and the `signal` option all end the same way, with or without a running tool: `stream.end` has status `"cancelled"` and your reason, and `generate()` resolves instead of throwing. A `signal` aborted without a nonempty string reason, such as with an `Error`, and an abort with an empty `reason` record `"Cancelled"` (exported as `DEFAULT_CANCEL_REASON`), in process and over HTTP; a cancelled graph run uses the same rule. A reason that cannot be stored, because it holds U+0000 or a lone surrogate, makes `agent.abort()` and `session.abort()` reject with `InvalidData` before anything stops. Over HTTP, an abort with such a reason is a 400, also for a graph run. `run.abort()` and a `signal`, a graph run's too, cannot refuse one: they cancel and record `"Cancelled"`.

### Choosing how to cancel

| Method | Reaches the execution from | While a tool runs | Keeps your reason |
| --- | --- | --- | --- |
| `agent.abort(id, { reason })` | Anywhere in the process that knows the ID; with storage, also another process once the execution waits or its process is gone | Ends `"cancelled"`; the call is marked interrupted | Yes |
| `run.abort(reason)` | Code that holds the `stream()` handle | Ends `"cancelled"`; the call is marked interrupted | Yes |
| `signal` option | Whatever owns the `AbortController`, such as a request; only while the execution runs, not while it waits for a person | Ends `"cancelled"`; the call is marked interrupted | Yes, when the reason is a string |
| `session.abort()` | The Session, for executions it started | See the [Session reference](../../reference/session.md#abort) | |
| Leaving the `for await` loop | Nothing; the execution keeps running | | |
