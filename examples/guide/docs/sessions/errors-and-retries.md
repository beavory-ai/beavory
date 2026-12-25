---
title: Errors and retries
description: "Show a failed answer, and retry it without sending the message again."
---

# Errors and retries

An answer can fail, for example when the provider is overloaded. The message is not lost: it is already in the Thread, and the Session can continue from there.

## Notice a failure

`followUp()` only queues the message, so it doesn't throw when the answer fails. The end of the answer tells you:

```ts
import { stream } from "@beavory/core";

session.subscribe(stream.end, event => {
  const { status, reason, error } = event.payload;
  if (status === "failed") console.error(error?.code, error?.message);
  if (status === "stopped") console.warn("A limit was reached:", reason); // for example "MaxTurns"
});
session.subscribe(stream.error, event => console.error(event.payload.error.message));
```

| You get | It means | What to do |
| --- | --- | --- |
| `stream.end` with `"failed"` | The provider, a plugin or the answer's schema failed | Show the error and offer a [retry](#retry-the-answer) |
| `stream.end` with `"stopped"` | A [limit](../agents/limits.md) or a plugin ended it | Send a new message, or raise the limit |
| `stream.end` with `"interrupted"` | A tool was cut off, and nobody knows whether it did its work | [Recover](../state/recovery.md) or abort it |
| `stream.error` | Beavory could not start or save the answer, for example because the database is down | Fix the cause, then read the state again |
| `session.input.discarded` | A message behind the failed answer was dropped | Let the person send it again |

`session.state.get()` holds the same `status`, `reason` and `error`, also after a restart.

## Retry the answer

Don't send the message again: it is already in the Thread, and the model would see it twice. Continue the failed answer with its ID:

```ts
const { status, streamId } = session.state.get();
if (status === "failed" && streamId) await session.recover({ streamId });
```

The answer continues from its last saved step. Tools that finished don't run again, and the events go to the same subscribers, ending with a new `stream.end`.

You can change the model or a limit for the retry:

```ts
await session.recover({ streamId, model: "gpt-5-mini", limits: { maxModelAttempts: 80 } });
```

`recover()` refuses in these cases:

| Error | Why | Instead |
| --- | --- | --- |
| `InvalidTransition` | Something else ran on the Thread after the failure | Send a new message |
| `AlreadyTerminal` | The answer completed, stopped or was cancelled, or its JSON didn't match the `outputSchema` | Send a new message |
| `ResumeIncompatible` | A tool, plugin or model it needs is no longer registered | Register it again |
| `OwnerActive` | Another process still holds the Thread, for up to 30 seconds after a crash | Wait and try again |

Beavory never retries by itself. For automatic retries, use a [`model.recover` hook](../../plugins/plugins-and-hooks/loop-control.md#retry-failed-model-calls-with-modelrecover). [Errors and retries of an Agent](../agents/errors-and-retries.md#retry-a-failed-execution) has the details of what a retry repeats.

## Errors from the Session itself

These are thrown by the call, before anything runs:

| Error | Why | What to do |
| --- | --- | --- |
| `ThreadNotSelected` | The Session has no Thread yet | Call `session.thread.create()` first |
| `SessionBusy` | A Thread or model operation is not finished, or an answer is running | Await the operation, or `abort()` the answer |
| `InputQueueFull` | More than 100 messages or 4 MiB are waiting | Slow down the sender |
| `Disposed` | The Session was closed | Get it again with `controller.getSession(id)` |
