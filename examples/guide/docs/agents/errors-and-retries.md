---
title: Errors and recovery
description: "Know what a failed run returns, retry it, and continue a run after a crash."
---
# Errors and recovery

A run can fail because the provider is down, a plugin throws or storage is unavailable. The result tells you what happened, and a failed run can continue from its last saved step without sending the question again.

## Handle a failed execution

An execution fails when something other than a tool breaks: the model provider returns an error, a plugin throws, or storage is unavailable. Failures inside a tool go to the model instead; see [Handle errors](tools.md#handle-errors). A tool whose outcome became unknown, for example because the execution stopped while it ran, ends the execution with status `"interrupted"` instead; recover it, or in a Session recover or abort it (see [State and checkpoints](#recover-after-a-crash)).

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

`result.error` and the event's `error` are an `ErrorInfo`: plain data with `code`, `message`, `source` (`"provider"`, `"plugin"`, `"storage"` and so on) and, for provider errors, provider details such as the HTTP `status`. The codes are in the [Errors reference](../../reference/errors.md). An error thrown from a hook that only watches, such as `turn.start` or `tool.end`, is reported as a `diagnostic` event but doesn't fail the execution. Beavory doesn't retry a failed model request by itself; a plugin can retry from a `model.recover` hook, and each attempt counts toward `maxModelAttempts`. To let a person retry, see [Retry a failed execution](#retry-a-failed-execution).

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
- **It starts at the last step the execution saved.** A model request that failed is sent again with the same history. Your retry is the decision: `model.recover` hooks are not asked, so a plugin policy that never resends a request doesn't apply to a manual retry. The hooks since that step run again, and `context.prepare` can still block the request. A decision a hook already returned for this step stays, also with a new `context`, but pass `model` and `model.select` is asked again, for that model; see [Recover after a crash](#recover-after-a-crash). Tool calls that already finished don't run again. Tools that were still running are handled as after a crash: see [Recover after a crash](#recover-after-a-crash).
- **Limits carry over.** The failed request counted toward `maxModelAttempts`. With `session.recover()` or an Agent's `{ recover }`, pass `limits` to raise a limit and `model` or `modelOptions` to change the model, as for any recover. The HTTP route and the client's `recover()` take the same `model`, `modelOptions`, `context` and `limits`.
- **Only while it is the Thread's latest work.** Once anything else ran on the Thread, such as the next `followUp()`, `recover` rejects with `InvalidTransition`. A plugin that commits Thread plugin state from a `stream.end` handler, with `context.state.commit()`, also moves the Thread on, so the failure can no longer be retried. An execution that completed, stopped or was cancelled rejects with `AlreadyTerminal`; only `"failed"` can be retried.
- **An output failure is final.** An execution that failed because its answer did not match the `outputSchema` (`InvalidData` with `details.target` `"output"`) rejects with `AlreadyTerminal` before anything runs, because a retry would read the same saved answer again: send new input instead.
- **It needs stored Threads.** A Session or a Controller-bound Agent can retry; a standalone Agent throws `RecoveryUnsupported`. With the default in-memory backend a retry works only while the process runs; add a [storage plugin](../../integrations/storage.md) to retry after a restart.
- **Nothing retries by itself.** Each retry is your call. For automatic retries, use a [`model.recover` hook](../../plugins/plugins-and-hooks/hooks.md#retry-failed-model-calls-with-modelrecover).

## Recover after a crash

A run can take minutes, and your process can stop in the middle: a crash, a killed container, a deploy. The run can continue from its last saved step instead of starting again.

This needs a [Controller](../controller.md) with [storage](../storage.md#choose-storage). An Agent alone keeps its steps in memory, so nothing is left after a crash, and `recover` throws `RecoveryUnsupported`.

### Continue the run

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

### What happens to the work

| When the process stopped | What `recover` does |
| --- | --- |
| Between two steps | Continues with the next one |
| While the model was answering | Asks your `model.recover` hook. Without one it throws `RecoveryRequired`, because you may already have paid for that request |
| While a tool was running | Asks the tool's [`recovery`](tools.md#recover-a-tool-call) whether the work was done. Without one, the run ends as `"cancelled"` with reason `ToolOutcomeUnknown` |
| While it waited for a person | Returns the question again. Answer it with [`resume`](suspend-and-resume.md) |

Messages and tool results that were saved stay as they are, and a finished tool does not run again.

### Allow a second model request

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

### When it can't continue

| Error | Why | What to do |
| --- | --- | --- |
| `OwnerActive` | The stopped process still holds the run, for up to 30 seconds | Wait and try again |
| `RecoveryRequired` | The model was answering, and no hook allows a second request | Add the plugin above for the next run, and drop this one |
| `ResumeIncompatible` | A tool, plugin or model of the run is no longer registered | Register it again |
| `AlreadyTerminal` | The run had already ended | Nothing; read its stored result |
| `StreamNotFound` | The ID is wrong, or the run belongs to a Session | Use [`session.recover()`](../sessions/errors-and-retries.md#recover-after-a-crash) for a Session's run |

To drop a run instead, call `agent.abort(streamId)`. It doesn't have to be recovered first.

A run that ended as `"failed"`, for example because the provider was down, continues with the same call; see [Errors and retries](#retry-a-failed-execution).
