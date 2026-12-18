---
title: Plugins and hooks
description: Plugins extend Tessar through hooks. Learn the four hook kinds, decision values, and how results combine.
---

# Plugins and hooks

A plugin is a class that implements `Plugin`. Its `setup(tessar)` method registers tools, models, storage and hooks. Pass instances to a Controller; setup and cleanup follow the Controller's lifecycle.

## Why it exists

Core stays small on purpose. Logging, storage, workspace tools and approval policies are plugins. They need a stable way to observe a run, change what the model sees, and block actions without editing the loop. That is what hooks are: named extension points with a defined contract.

## Write a plugin

```ts
import {
  Controller, buildInstruction, context, tool,
  type Plugin, type PluginContext,
} from "@tessar/core";
import { createTool } from "@tessar/core/tool";
import { z } from "zod";

class AppInfoPlugin implements Plugin {
  readonly id = "app-info";

  setup(tessar: PluginContext): void {
    tessar.tools.register(createTool({
      name: "app_info",
      description: "Read the application's name.",
      inputSchema: z.object({}),
      execute: () => ({ name: "My assistant" }),
    }));

    // Transformation: add an instruction section.
    tessar.hook(context.prepare, event => ({
      ...event.payload,
      instructions: buildInstruction([
        ...event.payload.instructions.sections,
        { id: "app-info:instructions", order: 1000, content: "Use app_info for app questions." },
      ]),
    }));

    // Decision: block one tool.
    tessar.hook(tool.before, event =>
      event.payload.tool.name === "delete_all"
        ? { decision: "deny", reason: "Not allowed." }
        : undefined);
  }
}

const controller = new Controller({ id: "my-app", agent, plugins: [new AppInfoPlugin()] });
await controller.initialize();
```

Import event groups such as `context`, `tool`, `model`, `stream`, `thread` and `session` for autocomplete. Their values are ordinary strings: `thread.beforeDelete === "thread.before-delete"`.

On an initialized Controller, `controller.plugins.attach(plugin)` and `detach(id)` change the active plugins for future executions.

## The four hook kinds

Every event has one kind. The kind defines what your handler may return and how multiple handlers combine.

| Kind | Your handler | Combining |
| --- | --- | --- |
| Notification | Observes. Return value is ignored. | Every handler runs. A thrown error is reported as a diagnostic and does not stop the run. |
| Transformation | Returns a replacement payload, or nothing to keep it. | Handlers run in registration order; each sees the previous result. A thrown error fails the operation. |
| Decision | Returns a decision object, or nothing to abstain. | A terminal decision wins; see below. A thrown error fails the operation. |
| Barrier | Awaited work that must finish, such as `shutdown`. | Runs even when the execution is cancelled. A thrown error is not swallowed. |

Examples: `text.delta` and `tool.end` are notifications. `context.prepare`, `provider.request`, `tool.prepare` and `tool.result` are transformations. `stream.before`, `tool.before`, `turn.decision` and `model.select` are decisions. `shutdown` is a barrier.

`context.prepare` and `provider.request` change what is sent to the model. They do not rewrite stored history. Payloads are immutable, so return a new object.

## Decision values

The full table and merge rule are in [Decisions](../reference/decisions.md).

A decision handler returns `{ decision, reason? }`. Each decision event accepts a fixed set of values, and anything else fails with `InvalidHookResult`.

| Event | Accepted values |
| --- | --- |
| `stream.before` | `allow`, `stop`, `suspend` |
| `tool.before` | `allow`, `deny`, `stop`, `suspend` |
| `turn.decision` | `allow`, `continue`, `stop`, `suspend` |
| `model.select` | `allow`, `select`, `suspend` |
| `model.recover` | `deny`, `retry`, `suspend` |
| `session.model.before-change`, `session.thread.before-switch`, `thread.before-fork`, `thread.before-rename`, `thread.before-delete` | `allow`, `deny` |

`deny` skips or vetoes one action. On `tool.before` the model receives the reason as the tool result and the run continues. On the operation gates (`session.*` and `thread.*`) the operation is rejected. `stream.before` and `turn.decision` have no `deny`: use `stop` to end the stream.

Recovery applies the initial `stream.before` decision before opening the first turn. If the decision chain has not saved a cursor yet, recovery supplies the initial messages from committed history.

The final assistant message returned by `message.prepare` determines which tool calls run. The prepared message and its tool records are committed together.

Rules for combining handlers:

- `deny` and `stop` are terminal. Later handlers cannot overturn them, and remaining handlers are skipped.
- A plain `allow` never overrides an earlier non-allow choice.
- `suspend` stops the chain and persists a request for later input. It must name a registered interruption (`definitionId`, `pluginId`, `definitionVersion`) and carry a JSON `payload`.
- Otherwise the latest decision wins. Returning nothing abstains.

## What plugins can register

| API | Purpose |
| --- | --- |
| `tessar.tools.register(tool)` | Add a tool |
| `tessar.models.register(provider)` | Add a model provider |
| `tessar.storage.register(backend)` | Select the storage backend |
| `tessar.agent.register(agent)` | Register an Agent the plugin owns |
| `tessar.state.define(definition)` | Define checkpointed plugin state |
| `tessar.effects.register(definition)` | Define a tracked effect |
| `tessar.interruptions.register(definition)` | Define a resumable interruption |
| `tessar.hook(event, handler)` | Observe, transform or decide |
| `tessar.defer(cleanup)` | Release resources on dispose |

Delegation and subagents are plugin behavior. Registering an Agent does not give it the parent's hooks, history or tools.

## Next

- [State and checkpoints](../docs/state-and-checkpoints.md) show how plugin state is saved.
- [Tools](../docs/tools.md) cover in-tool suspension, the alternative to a `tool.before` gate.
- The Guides section covers loading plugins from a packaged CLI with `PluginManager`, and the Reference lists [all events](../reference/events-and-hooks.md) and [decision values](../reference/decisions.md).
