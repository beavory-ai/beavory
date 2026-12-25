---
title: Decisions
description: The values each decision hook accepts, the shape of a suspension, and how decisions from several handlers merge.
---

# Decisions

A decision hook returns `{ decision, reason? }` or nothing to abstain. Each event accepts a fixed set of values. Anything else fails with `InvalidHookResult`. For when to use them, see [Plugins and hooks](../plugins/plugins-and-hooks/index.md); for the events themselves, see [Events and hooks](events-and-hooks.md).

## Allowed values

| Event | Allowed values |
| --- | --- |
| `stream.before` | `allow`, `stop`, `suspend` |
| `tool.before` | `allow`, `deny`, `stop`, `suspend` |
| `turn.decision` | `allow`, `continue`, `stop`, `suspend` |
| `model.select` | `allow`, `select`, `suspend` |
| `model.recover` | `deny`, `retry`, `suspend` |
| `session.model.before-change` | `allow`, `deny` |
| `session.thread.before-switch` | `allow`, `deny` |
| `thread.before-fork` | `allow`, `deny` |
| `thread.before-rename` | `allow`, `deny` |
| `thread.before-delete` | `allow`, `deny` |

`stream.before` and `turn.decision` have no `deny`; use `stop`.

## Meaning of each value

| Value | Effect |
| --- | --- |
| `allow` | Proceed. Never replaces an earlier decision. |
| `deny` | Veto one action. On `tool.before` the model receives the reason as the tool result and the run continues. On operation gates (`session.*`, `thread.*`) the operation is rejected. On `model.recover` the attempt is not retried. |
| `stop` | End the whole stream with the reason. |
| `continue` | `turn.decision` only: run another turn. |
| `retry` | `model.recover` only: try the model call again. |
| `select` | `model.select` only: use another model. Requires `model: { providerId, modelId, connectionId? }` with non-empty strings. |
| `suspend` | Pause the stream and persist a request for later input. |

## Suspend

```ts
{
  decision: "suspend",
  pluginId: "approvals",
  definitionId: "approve-delete",
  definitionVersion: 1,
  payload: { path: "/tmp/data" }, // must be JSON
}
```

`pluginId` and `definitionId` must be non-empty strings, `definitionVersion` an integer of at least 1, and `payload` JSON. Build it with `context.suspend(definition, payload)` (no payload when the definition has no `payloadSchema`; the stored payload is then `null`) from an interruption your plugin registered; see [`defineInterruption()`](plugin.md#interruptions). Resume with the interrupt record and its answer, `{ resume: { interrupt, value } }`; see [State and checkpoints](../docs/sessions/suspend-and-resume.md#rules-for-an-answer).

The stored interrupt has `kind: "decision"` and the interruption's id as `definitionId`. When the plugin package declares the interruption in `InterruptionMap` ([Type plugin tools and interruptions](../plugins/plugins-and-hooks/suspend-and-resume.md#type-plugin-tools-and-interruptions)), a typed Agent lists it in `InterruptOf<typeof agent>`, and `switch (interrupt.definitionId)` narrows `payload` and the answer `resume` accepts:

```ts
const { interrupt } = await agent.generate("Delete /tmp/data.");
switch (interrupt?.definitionId) {
  case "approve-delete": // InterruptionMap: { "approve-delete": typeof approveDelete }
    console.log(interrupt.payload?.path); // approveDelete's payloadSchema output
    await agent.generate({ resume: { interrupt, value: { approved: true } } }); // its responseSchema input
    break;
  case "refund": // a tool of the Agent with a responseSchema
    await agent.generate({ resume: { interrupt, value: { approved: false } } });
}
```

## Merge rule

Handlers run in registration order and results merge one by one:

- `deny` and `stop` are terminal. The chain ends and later handlers cannot overturn them.
- `suspend` stops consultation of the remaining handlers.
- A plain `allow` never replaces an earlier decision.
- Otherwise the latest decision wins. Returning nothing abstains.

A handler that throws fails the operation. For execution events such as `tool.before`, that ends the whole stream as `failed`.

The set of handlers is fixed when an execution starts. After a resume or a recovery, only handlers that were registered at the start are consulted, so a `model.recover` handler must be attached before the execution it should recover begins.

## Helpers

`@beavory/core` exports `ToolDecision` (`allow()`, `deny(reason)`, `stop(reason)`), `TurnDecision` (`allow()`, `continue()`, `stop(reason)`) and `InputDecision` (`continue(messages)`, `handled({ output })`, `reject(error)`) for building results. `InputDecision` is for `input.prepare`, a transformation, not a decision hook.
