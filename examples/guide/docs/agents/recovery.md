---
title: Recover after a crash
description: "Continue a run that was cut off when your process stopped."
---

# Recover after a crash

A run can take minutes, and your process can stop in the middle: a crash, a killed container, a deploy. The run can continue from its last saved step instead of starting again.

This needs a [Controller](../controller/index.md) with [storage](../controller/storage.md). An Agent alone keeps its steps in memory, so nothing is left after a crash, and `recover` throws `RecoveryUnsupported`.

## Quickstart

Save the run's two IDs when it starts, for example with the job it belongs to:

```ts
const run = agent.stream("Send the weekly report to every customer.");
await jobs.save("weekly-report", { threadId: run.threadId, streamId: run.id }); // jobs is your own table

for await (const event of run) {
  if (event.type === stream.end) await jobs.remove("weekly-report");
}
```

After a restart, look for runs that were not finished and continue them. Create the same Agent and Controller first, with the same database:

```ts
await controller.initialize();

const unfinished = await jobs.get("weekly-report");
if (unfinished) {
  const result = await agent.generate({ recover: unfinished });
  console.log(result.status); // "completed"
  await jobs.remove("weekly-report");
}
```

`agent.stream({ recover })` does the same and returns the events of the rest of the run.

## What happens to the work

| When the process stopped | What `recover` does |
| --- | --- |
| Between two steps | Continues with the next one |
| While the model was answering | Asks your `model.recover` hook. Without one it throws `RecoveryRequired`, because you may already have paid for that request |
| While a tool was running | Asks the tool's [`recovery`](tools/recovery.md) whether the work was done. Without one, the run ends as `"cancelled"` with reason `ToolOutcomeUnknown` |
| While it waited for a person | Returns the question again. Answer it with [`resume`](suspend-and-resume.md) |

Messages and tool results that were saved stay as they are, and a finished tool does not run again.

## Allow a second model request

Beavory does not repeat a model request on its own. If paying twice is fine for you, say so in a plugin:

```ts
import { model, type Plugin } from "@beavory/core";

export const retryInterruptedCalls: Plugin = {
  id: "retry-interrupted-calls",
  setup(beavory) {
    beavory.hook(model.recover, event => {
      if (event.payload.error.code === "InterruptedModelCall") return { decision: "retry" };
    });
  },
};
```

Add it to the Controller's `plugins` from the start. A run only asks the hooks that were there when it began, so adding the plugin after the crash is too late.

## When it can't continue

| Error | Why | What to do |
| --- | --- | --- |
| `OwnerActive` | The stopped process still holds the run, for up to 30 seconds | Wait and try again |
| `RecoveryRequired` | The model was answering, and no hook allows a second request | Add the plugin above for the next run, and drop this one |
| `ResumeIncompatible` | A tool, plugin or model of the run is no longer registered | Register it again |
| `AlreadyTerminal` | The run had already ended | Nothing; read its stored result |
| `StreamNotFound` | The ID is wrong, or the run belongs to a Session | Use [`session.recover()`](../sessions/recovery.md) for a Session's run |

To drop a run instead, call `agent.abort(streamId)`. It doesn't have to be recovered first.

A run that ended as `"failed"`, for example because the provider was down, continues with the same call; see [Errors and retries](errors-and-retries.md#retry-a-failed-execution).
