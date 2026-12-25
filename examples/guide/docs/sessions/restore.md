---
title: Restore after a restart
description: "Open a stored Session in a new process, and decide what to do with unfinished work."
---

# Restore after a restart

With a storage plugin, a conversation outlives the process that started it. You need its Session ID to open it again.

## Open a stored Session

With a storage plugin, a Session outlives the process. Keep its ID, for example in your user's cookie or your own database, and restore it:

```ts
import { text } from "@beavory/core";

const session = await controller.getSession(savedSessionId, { scope: { userId: "customer-7" } });
if (!session) throw new Error("Conversation not found");

session.subscribe(text.delta, event => process.stdout.write(event.payload.delta)); // subscribe again
console.log(session.thread.getId(), session.model.get(), session.state.get().status);
```

The restored Session has its scope, metadata, selected Thread and model. Its snapshot is rebuilt from storage, with `status: "idle"` if nothing was in progress, or `"failed"` if the last answer failed and nothing ran after it. What is not restored: your subscribers (subscribe again) and input that was queued but not started (it was in memory).

A restored Session never continues unfinished work by itself. If the process stopped while an answer was paused for approval, `session.state.get().interrupt` holds the question; answer it with `resume()`. If it stopped in the middle of an answer, the Thread still shows that answer as active, and new input waits in the queue until you `recover()` or `abort()` it. [The table below](#what-must-match-and-what-to-do-next) lists each case, and [Storage](../../integrations/storage.md) has a complete restore example.

## What must match, and what to do next

To restore a Session in a new process, three things must match the process that created it:

- **The same storage.** Build the Controller with the same storage plugin and database. With the default in-memory backend, nothing survives.
- **The same Agent `id`.** A stored Session belongs to one Agent. Restoring it with an Agent that has another `id` throws `SessionAgentMismatch`.
- **The same model connection.** Beavory stores which connection a Session's model uses, so a restored conversation does not move to other credentials or another endpoint by accident. `OpenAIChat` generates a random `connectionId` per instance unless you set one, so set a fixed, non-secret `connectionId`, as in [Wait across a restart](suspend-and-resume.md#wait-across-a-restart). Otherwise `getSession()` throws `ModelContextIncompatible`.

`controller.getSession(id, { scope })` then returns the Session with its selected Thread and model. Unfinished work does not continue by itself. Check what is waiting and decide:

| `session.state.get()` after restore | What happened | What to do |
| --- | --- | --- |
| `status: "idle"` | Nothing was running. | Send new input with `followUp()`. |
| `status: "failed"` with a `streamId` and an `error` | The last answer failed and nothing ran on the Thread after it. Once anything else runs, a restore shows `"idle"`; a cancelled or completed answer always restores as `"idle"`. | `session.recover({ streamId })` to [retry it](errors-and-retries.md#retry-the-answer), or send new input with `followUp()` |
| `status: "suspended"` with an `interrupt` | A tool or hook paused for input. | `session.resume({ interrupt, value })` |
| Another status, such as `"running"` | The process stopped while the answer was running. The status is the last one saved. | `session.recover({ streamId })`, or `session.abort()` to drop the answer |

Until you resume, recover or abort, new `followUp()` input on that Thread is accepted but waits in the queue. That way a new message never starts on top of a half-finished answer.
