---
title: Recover after a crash
description: "Continue an answer that was cut off, without repeating a model call or a tool."
---

# Recover after a crash

A process can stop at any moment: a crash, a killed container, a deploy. Beavory continues from the last saved step, and asks you when it cannot know whether something already happened.

## Recover an answer

If the process stops while an answer is running (a crash, a killed container, a deploy without a graceful shutdown), the Thread still shows that answer as active. Restore the Session, find the answer and recover it:

```ts
const thread = await session.thread.get(session.thread.getId()!);
const { activeStreamId } = await thread!.snapshot();
if (activeStreamId && session.state.get().status !== "suspended") {
  await session.recover({ streamId: activeStreamId });
}
```

`recover()` continues from the last checkpoint. It never replays the whole answer: messages and tool results that were saved stay as they are. What happens next depends on where the answer stopped:

| Stopped | What `recover()` does |
| --- | --- |
| Between steps | Continues the answer. |
| Waiting for the model's reply | Marks that model call `interrupted`, unless its failure is already saved, and asks `model.recover` hooks. Calls the model again only if one returns `retry`; otherwise rejects with `RecoveryRequired`. |
| Running tools | Asks each unfinished tool's `recovery.reconcile()` what happened. Without a `recovery`, ends the answer as `cancelled` with reason `ToolOutcomeUnknown`. |
| Paused for input | Emits `stream.suspended` again; answer it with `resume()`. |

Hooks that ran after the last checkpoint run again. Which ones depends on what was saved last:

| Process lost before this was saved | Hooks that `recover()` runs again |
| --- | --- |
| The first model call of the answer | `stream.before`, `turn.start`, `model.select`, `context.prepare`, and `message.prepare` of a signal not yet delivered |
| The model's reply | `model.recover`; if it returns `retry`, a new call with `model.select`, `context.prepare`, `provider.request`, `model.response` and the reply's `message.prepare` |
| The start of the turn's first tool | `tool.prepare`, `tool.before` |
| The message of a tool whose result is saved | `tool.result` and that message's `message.prepare`; the tool does not run |
| The next model call after a turn | `turn.end`, `turn.decision`, then `turn.start`, `model.select`, `context.prepare` of the next turn, and `message.prepare` of a signal not yet delivered |
| The end of the answer | `turn.end`, `turn.decision`, and `message.prepare` of an output repair message |

A turn whose start was not saved starts again with a new `turnId`. The hooks start from the plugin state of the last checkpoint; [Session and Agent state](plugin-state.md#state-for-one-answer-a-session-or-an-agent) is saved outside checkpoints and keeps what they already wrote.

A decision that a `stream.before`, `model.select`, `turn.decision`, `tool.before` or `model.recover` hook returned is saved at once and not asked for again for the same step. This also holds when you pass a new `context` to `recover()`: an approval given under the old context stays. Only `model.select` is asked again, when you pass a `model`. A hook that returned nothing has decided nothing, so it can run again. A finished tool never runs again, and a saved reply is never asked for again.

Put work that must happen once, such as sending a message, in an [effect](../../reference/plugin.md#effects). Transformation and decision hooks have `context.effects`; `turn.start` and `turn.end` do not. In `message.prepare` for the input, nothing is saved yet and `effects.execute()` throws `UnsupportedBoundary`. Use `context.prepare` for work at the start of a turn and `turn.decision` for work at its end, with the `turnId` in the effect's key.

Notifications are not sent again for something that was already saved. If the process stops right after a save, the notifications that follow it are lost: `stream.started` and `input.received` after the input, `model.start` and `tool.start` after the checkpoint that comes before the call, `message.committed` and `model.end` after a reply, `message.committed` and `tool.end` after a tool's message, `model.error` after a failed model call, and `checkpoint.committed` after any checkpoint. For a complete count of tool calls, read the stored records with `controller.queries.listRecords("tool_executions", threadId)` and follow `nextCursor`.

`stream.end` is lost too when the process stops right after the `Terminal` checkpoint, and so is the `turn.end` of a turn that was cut off. The answer is stored as ended, so `recover()` rejects with `AlreadyTerminal` (an answer stored as `failed` can still be retried). If your code must act on every ended answer, do not rely on `stream.end` alone: after a restart, read the stored Streams with `controller.queries.listRecords("streams", threadId)` and handle those with an `endedAt` that you have not handled yet.

`recover()` also retries an answer that ended `failed`, from the last checkpoint before its `Terminal` one, as long as that `Terminal` checkpoint is still the Thread's current checkpoint; see [Retry a failed execution](../agents/errors-and-retries.md#retry-a-failed-execution). The retry's checkpoints follow the `Terminal` one, which stays in `listCheckpoints()`, but carry the history and plugin state of the checkpoint the retry started from. It rejects with `InvalidTransition` once the Thread has moved on, and with `ResumeIncompatible` when the step it would continue from cannot be continued.

`recover()` also rejects with `StreamNotFound` for an unknown Stream, `AlreadyTerminal` for an answer that completed, stopped or was cancelled, or that failed because its answer did not match the `outputSchema` (send new input instead), `OwnerActive` while the crashed process's lease is still live (see [Ownership and leases](leases.md#ownership-and-leases)), and `ResumeIncompatible` when something the answer needs is no longer registered (see [What must match to continue](#what-must-match-to-continue)).

Executions you started with `agent.generate()` or `agent.stream()` on a Controller-bound Agent, without a Session, recover the same way through the Agent: `await agent.generate({ recover: { threadId, streamId } })` resolves with the outcome, and `agent.stream({ recover: { threadId, streamId } })` returns its events. To drop it instead, call `agent.abort(streamId)`; nothing is recovered first. An execution that a Session runs, or was the last to continue, is recovered and aborted through a Session. A standalone Agent keeps nothing to recover from and throws `RecoveryUnsupported`.

A graceful shutdown is different from a crash. `controller.dispose()` cancels running answers (they end with `status: "cancelled"`) and leaves paused ones pending, so there is nothing to recover afterwards.

### Model calls: RecoveryRequired and model.recover

When the crash happened while Beavory waited for the model, it cannot know whether the provider finished the request: you may already have been billed, and the model may have run server-side tools. So Beavory does not call the model again unless you say so. Without a policy, `recover()` rejects with `RecoveryRequired`, the Thread stays active, and you choose: add a policy and recover again, or `abort()` to drop the answer.

A `model.recover` hook is that policy. It runs whenever a model call fails, and after a crash: with the error code `InterruptedModelCall`, or with the real error when the call had failed and that was saved before the crash:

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

The hook must be attached when the answer **starts**, not only when you recover it. The hooks an answer may consult are fixed at its start, so a plugin you add in the recovering process is not asked, and `recover()` still rejects with `RecoveryRequired`. Put the plugin in the Controller's `plugins` in every process. A retry counts against the answer's model-attempt limit, and a hook that returns `retry` for every error retries ordinary provider failures too, which is why the example checks the code.

### Tool calls: recovery and ToolOutcomeUnknown

When the crash happened while a tool was running, its action may or may not have happened: the payment may have gone through, the email may have been sent. Beavory never guesses. Without help, recovery ends the answer as `cancelled` with reason `ToolOutcomeUnknown`, and the model's history gets this tool result in place of the missing one:

```
Tool execution was interrupted. Its effects may already have been applied.
```

The tool does not run again. Input queued behind the answer is kept, so the next message can ask the model what to do, or a person can check the external system.

To let recovery find out what happened, give the tool a `recovery`. Beavory saves the tool's **idempotency key**, an ID for this one call, before the tool runs. After a crash, it passes the key to `reconcile()`, which checks the outside system:

```ts
import { defineTool } from "@beavory/core/tool";
import { z } from "zod";

interface Charge { id: string; amountCents: number }
declare const payments: {
  charge(request: { amountCents: number; idempotencyKey: string }): Promise<Charge>;
  findCharge(idempotencyKey: string): Promise<Charge | null>;
};

const chargeOrder = defineTool({
  name: "charge_order",
  description: "Charge the customer for an order.",
  inputSchema: z.object({ orderId: z.string(), amountCents: z.number().int() }),
  recovery: {
    idempotencyKey: (_input, { id }) => id,
    reconcile: async ({ key }) => {
      const charge = await payments.findCharge(key);
      if (!charge) return { status: "safeToRetry" };
      return { status: "completed", output: `Charged ${charge.amountCents} cents (${charge.id}).` };
    },
  },
  execute: async ({ amountCents }, context) => {
    // The same ID the key was built from, so the provider deduplicates retries.
    const charge = await payments.charge({ amountCents, idempotencyKey: context.toolExecutionId });
    return `Charged ${charge.amountCents} cents (${charge.id}).`;
  },
});
```

`reconcile()` returns one of three outcomes:

- `{ status: "completed", output }`: the action happened. The output is saved as the tool result, and the answer continues without running the tool.
- `{ status: "safeToRetry" }`: the action did not happen. The tool runs again in the original call's slot, so it does not count as an extra tool call.
- `{ status: "unknown" }`: you cannot tell either. The answer ends with `ToolOutcomeUnknown`, as without `recovery`.

Checkpoints do not make outside actions happen exactly once; your idempotency key and `reconcile()` do. For work that a plugin runs, such as a deploy started from a hook, use an **effect** instead: a registered action that Beavory runs at most once per key within a Thread and reconciles the same way. See [Reference: effects](../../reference/plugin.md#effects).

## What must match to continue

When an answer starts, Beavory records in its checkpoint which capabilities it runs with: the tools, the model provider and its connection, and every plugin hook except plain notifications, which only observe. A resume or recover checks that list against what the current Controller has registered. If a required tool, provider or hook is missing, or registered with another version or configuration, the call rejects with `ResumeIncompatible`.

This protects a paused answer from continuing under different rules than it started with. In practice:

- Deploy the same tools and plugins to every process that may resume or recover a conversation.
- Removing a plugin with a `tool.before` hook, for example, makes answers that started with it unresumable. Finish or abort them first, or keep the plugin.
- Changing a tool's `responseSchema` while a question is pending makes that question unanswerable (`ResumeIncompatible`). Change it after pending questions are answered.
- To move a paused answer to another model, pass `model` to `resume()` or `recover()`. The provider of that model must be registered.
- The structured output schema must be the same: pass the call's `outputSchema` again to `resume` or `recover`, or none when the answer started without one. A different or missing schema makes the call `ResumeIncompatible`.
- Output repair turns continue where they were. The repair message commits together with the used retry and the next turn's position, so a crash after it recovers into that turn without asking again, and the used `outputRetries` count is kept.
