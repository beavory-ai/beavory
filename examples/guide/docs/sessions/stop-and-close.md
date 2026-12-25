---
title: Stop and close
description: "Cancel the current answer, or close a Session you no longer need."
---

# Stop and close

Stopping an answer and closing a Session are two different things: the first ends the work, the second only lets go of the handle.

## Stop an answer and close a Session

```ts
await session.abort({ reason: "user pressed stop" }); // cancel the current answer
await session.dispose();                  // close this Session handle
```

`abort({ reason })` cancels the running or paused answer on the selected Thread and resolves once the cancellation is stored; it rejects with the error when the end could not be stored, such as `StorageUnavailable`, or `OwnershipLost` when another process took the Thread over. An abort that arrives while one of the answer's awaited hooks is running, or that such a hook awaits, resolves once the cancel is accepted, not stored, because the answer cannot end until that hook returns. Handlers of per-delta events count: with a plugin that does I/O on `text.delta` or `reasoning.delta`, such as a logging or tracing plugin, an abort during model streaming often resolves before the cancellation is stored. The answer ends with `stream.end`, `status: "cancelled"` and your `reason` (default `"Cancelled"`), also when the answer completes before the abort reaches it: input queued before the answer ends is discarded with `cause: "cancelled"`, and input you send after `await session.abort()` runs. A tool call that was running gets a result telling the model it was cancelled, so the next answer sees a consistent history. When nothing is active, `abort()` does nothing.

`dispose()` closes the handle: it discards queued input, emits `session.closed` and removes your subscribers. The stored Session and its Threads stay, so you can restore it later. It throws `SessionBusy` while an answer is running, so call `abort()` first; a paused answer does not block it. After `dispose()`, every method throws `Disposed`. `controller.dispose()` closes every live Session for you.

Executions that a Session started are cancelled with `session.abort()`. `agent.abort(streamId)` is for executions you started directly on the Agent.
