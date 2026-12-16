---
title: Decisions
description: The values each decision hook accepts, the shape of a suspension, and how decisions from several handlers merge.
---

# Decisions

A decision hook returns `{ decision, reason? }` or nothing to abstain. Each event accepts a fixed set of values. Anything else fails with `InvalidHookResult`. For when to use them, see [Plugins and hooks](../concepts/plugins-and-hooks.md); for the events themselves, see [Events and hooks](events-and-hooks.md).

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

`pluginId` and `definitionId` must be non-empty strings, `definitionVersion` an integer of at least 1, and `payload` JSON. Resume with the interrupt id; see [State and checkpoints](../concepts/state-and-checkpoints.md).

## Merge rule

Handlers run in registration order and results merge one by one:

- `deny` and `stop` are terminal. The chain ends and later handlers cannot overturn them.
- `suspend` stops consultation of the remaining handlers.
- A plain `allow` never replaces an earlier decision.
- Otherwise the latest decision wins. Returning nothing abstains.

A handler that throws fails the operation.

## Helpers

`@tessar/core` exports `ToolDecision` (`allow()`, `deny(reason)`, `stop(reason)`), `TurnDecision` (`allow()`, `continue()`, `stop(reason)`) and `InputDecision` (`continue(messages)`, `handled({ output })`, `reject(error)`) for building results. `InputDecision` is for `input.prepare`, a transformation, not a decision hook.
