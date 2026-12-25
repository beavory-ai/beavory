---
title: Suspend and resume
description: "Show a pending question in the browser and send the answer back."
---

# Suspend and resume

When a tool or a hook asks a person, the question reaches the browser with the state. Show it, and send back the answer.

## Answer interruptions and recover work

A tool can pause a run to ask a person, for example to approve a refund. The run's status becomes `suspended`, and `state.interrupt` holds the question: its `id`, `payload` and the `responseJsonSchema` the answer must match. Answer it with `resume()`:

```ts
const state = await session.state.get();
if (state.status === "suspended" && state.interrupt) {
  await session.resume({ interrupt: state.interrupt, value: { approved: true } });
}
```

`resume()` returns a receipt; the rest of the turn arrives on the state stream. A direct run is answered like in core, through `generate()` or `stream()` with a `resume` input; the outcome's `interrupt` carries the `threadId` it needs:

```ts
const outcome = await agent.generate("Refund order 42.");
if (outcome.status === "suspended" && outcome.interrupt) {
  const done = await agent.generate({ resume: { interrupt: outcome.interrupt, value: { approved: true } } });
  console.log(done.status);
}
```

`stream({ resume })` returns a new state stream instead, and `generate({ recover: { threadId, streamId } })` or `stream({ recover })` continues or retries a direct run of an Agent the server registered through a Controller.

`session.recover({ streamId })` continues a turn that was cut off, for example by a server restart, and retries one that ended `failed`, for a Retry button, as long as it is still the Thread's latest work; otherwise it fails with 409 `InvalidTransition`, or 409 `AlreadyTerminal` for a turn that completed, stopped or was cancelled. It takes `{ streamId }` and the same call options as `followUp()`, so `{ limits: { maxModelAttempts: 8 } }` can raise a limit the failed turn hit; it returns a receipt and never happens by itself. See [Retry a failed execution](../agents/errors-and-retries.md#retry-a-failed-execution) and [Recover after a crash](../sessions/recovery.md#recover-an-answer).
