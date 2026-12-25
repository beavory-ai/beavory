---
title: How hooks work
description: "The kinds of hooks, every hook point, their order, and what happens when one fails."
---

# How hooks work

A hook is a function that Beavory calls at a fixed point of a run. What it returns can change what happens next.

## Write a hook

A hook handler receives two arguments: the event and a context. What it may return depends on the event's kind.

```ts
beavory.hook(tool.before, (event, execution) => {
  event.type;            // "tool.before"
  event.payload;         // { tool, toolCallId, toolExecutionId, arguments }
  event.threadId;        // which conversation
  event.streamId;        // which execution
  execution.signal;      // aborted when the execution is cancelled
  execution.state;       // plugin state
  execution.context;     // the execution's validated `context`, or null
  return undefined;      // abstain: let the call go on
});
```

Event names are plain strings. Import them from `@beavory/core` in groups for autocomplete: `context`, `input`, `stream`, `turn`, `model`, `provider`, `message`, `tool`, `thread`, `session`, plus `ready`, `shutdown` and `diagnostic`. `tool.before === "tool.before"` and `thread.beforeDelete === "thread.before-delete"`.

### The four kinds of hooks

| Kind | Examples | Your handler returns | With several handlers | If it throws |
| --- | --- | --- | --- | --- |
| Notification | `tool.end`, `text.delta`, `stream.end` | Nothing; the value is ignored | Every handler runs | Reported as a diagnostic; the run continues |
| Transformation | `context.prepare`, `tool.prepare`, `tool.result`, `input.prepare` | A replacement payload, or nothing to keep it | Each handler gets the previous handler's result | The operation fails |
| Decision | `tool.before`, `turn.decision`, `stream.before`, `thread.before-delete` | A decision such as `ToolDecision.deny(reason)`, or nothing to abstain | Merged; a denial or stop wins | The operation fails |
| Barrier | `shutdown` | Nothing; the work is awaited | Every handler runs, even after cancellation | The error is not swallowed |

Payloads are frozen. A transformation returns a new object, usually by spreading the old one: `({ ...event.payload, instructions })`.

During a run, Beavory awaits every handler, notifications included. A notification that writes to a slow destination slows the run by that much on every event. Queue or batch slow work yourself, as a log shipper would.

### Hook points in a run

A run that calls one tool passes these points, in this order. Notifications are left out except where they help you place the others:

```text
input.prepare           transform or answer the new input
stream.started
stream.before           allow, stop or suspend the whole execution
  turn.start
  model.select          pick another model for this request
  context.prepare       change the request the model sees
  provider.request      change the provider-specific request
  model.response        change the model's response
  message.prepare       change a message before it is stored
  for each tool call:
    tool.prepare        rewrite the arguments
    tool.before         allow, deny, stop or suspend this call
    tool.start
    tool.result         rewrite the result
    tool.end
  turn.end
  turn.decision         run another turn, end, or stop
stream.end
```

When a model call fails, `model.error` and then `model.recover` run, and `model.recover` may retry. Session and Thread operations have their own gates: `session.model.before-change`, `session.thread.before-switch`, `thread.before-fork`, `thread.before-rename` and `thread.before-delete`. A fork runs `thread.prepare` with `{ id?, scope, metadata? }`, then `thread.started` for the new Thread and `thread.forked`; its `thread.prepare` may set `id` (when none was given) and `metadata`. The handler cannot tell a fork from a create, so `title`, `instructions` and `messages` it returns are dropped on a fork, which keeps its source's: a plugin that sets a default title at create does not break forks. A changed `scope` fails with `ThreadScopeMismatch`; a changed supplied `id` or any other key fails with `InvalidConfiguration`. Every event, its payload and its context are listed in [Events and hooks](../../reference/events-and-hooks.md).

The hooks most plugins need:

| Hook | Runs | Use it to |
| --- | --- | --- |
| `input.prepare` | Once, before new input is stored | Rewrite input, answer it without the model, or reject it |
| `context.prepare` | Before every model request, so once per turn | Add instructions, hide tools, trim what the model sees |
| `tool.prepare` | Before each tool call is checked | Fill in or clamp arguments |
| `tool.before` | Before each tool call runs | Block, stop, or ask a person |
| `tool.result` | After each tool call, before the result is stored | Redact or shorten what the model reads |
| `tool.end`, `model.end`, `stream.end` | After the fact | Log, measure, notify |
| `turn.decision` | After each turn | Force another turn, or stop the loop |
| `model.recover` | After a failed model call | Retry on errors you know are temporary |

## Order between plugins

Handlers for one event run in a fixed order: plugins in the order of the Controller's `plugins` array, and inside a plugin in the order it registered them. A plugin attached later with `controller.plugins.attach()` comes after all of them.

How the results combine depends on the kind:

- **Transformations** form a chain. Each handler receives the payload as the previous one returned it, so the last plugin has the last word.
- **Decisions** merge one by one. `deny` and `stop` are final: the chain ends and later handlers are not called. `suspend` also ends the chain. A plain `allow` never replaces an earlier decision, so a permissive plugin cannot overturn a strict one. Otherwise the latest decision wins, and returning nothing abstains.
- **Notifications and barriers** all run. Their order matters only for side effects.

For example, with three plugins on `tool.before`, where the first allows, the second denies and the third would allow, the first two are called and the call is denied. The third never runs.

The handlers are fixed when an execution starts. Attaching or detaching a plugin affects the next execution, and a resumed or recovered execution consults only the handlers it started with. So a `model.recover` handler must be attached before the execution it should recover begins. Instruction sections sort by `order`, not by plugin order. The values each decision event accepts are listed in [Decisions](../../reference/decisions.md).

## When a hook fails

What a thrown error does depends on the kind:

| In a | A thrown error | The run |
| --- | --- | --- |
| Notification | Is reported as a `diagnostic` event | Continues |
| Transformation, such as `context.prepare` | Fails the operation | Ends with status `"failed"`; the error is on `result.error` |
| Decision, such as `tool.before` | Fails the operation, not only the one call | Ends with status `"failed"` |
| Session or Thread gate | Is thrown to the caller of that operation | No execution involved |

A decision value an event does not accept, such as `deny` from `turn.decision`, fails with `InvalidHookResult`. So does a `suspend` decision without a registered interruption's identity; always build one with `execution.suspend()`. After an execution is cancelled, transformation and decision handlers are no longer called; notifications and barriers still are.

To see failures from notifications and cleanups, hook `diagnostic`. A `diagnostic` handler that throws is ignored, so it cannot loop.
