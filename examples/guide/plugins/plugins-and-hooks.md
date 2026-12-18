---
title: Plugins and hooks
description: What a plugin is, how to write your first one, and how hooks let it change instructions, gate tools, ask a person and keep state.
---

# Plugins and hooks

A plugin adds behavior to every execution of a [Controller](../docs/controller.md) without changing the Agent or the loop. It is an object with an `id` and a `setup(tessar)` method. In `setup()` it registers tools, model providers, storage and hooks. A hook is a function Tessar calls at a named point in a run, such as just before a tool runs; it can watch, change what passes through, or decide what happens next.

Logging, storage backends, workspace tools and approval rules in Tessar are all plugins.

## Quickstart

This plugin gives the model a tool and adds one line to its instructions. Save it as `app-info.ts`:

```ts
import {
  Agent, Controller, buildInstruction, context,
  type Plugin, type PluginContext,
} from "@tessar/core";
import { createTool } from "@tessar/core/tool";
import { ScriptedProvider } from "@tessar/core/testing";
import { z } from "zod";

class AppInfoPlugin implements Plugin {
  readonly id = "app-info";

  setup(tessar: PluginContext): void {
    // A tool the model can call in every execution.
    tessar.tools.register(createTool({
      name: "app_version",
      description: "Read the application's version.",
      inputSchema: z.object({}),
      execute: () => ({ version: "1.4.0" }),
    }));

    // A hook that adds a section to the instructions of every model request.
    tessar.hook(context.prepare, event => ({
      ...event.payload,
      instructions: buildInstruction([
        ...event.payload.instructions.sections,
        { id: "app-info", order: 1000, content: "Call app_version when asked about the version." },
      ]),
    }));
  }
}

// ScriptedProvider replays a fixed answer, so this runs without an API key.
const model = new ScriptedProvider([{ text: "This is version 1.4.0." }]);
const agent = new Agent({ id: "assistant", model, instructions: "Be brief." });
const controller = new Controller({ id: "my-app", agent, plugins: [new AppInfoPlugin()] });

try {
  await controller.initialize();
  await agent.generate("Which version is this?");

  const request = model.calls[0]!;
  console.log(request.tools.map(tool => tool.name));
  console.log(request.instructions.sections.map(section => section.content));
} finally {
  await controller.dispose();
}
```

Run it with `node app-info.ts`. The model request shows what the plugin added:

```text
[ 'app_version' ]
[ 'Be brief.', 'Call app_version when asked about the version.' ]
```

What to know:

- `setup()` runs during `controller.initialize()`. Everything it registered is removed when the Controller is disposed. To release your own resources (a connection, a timer), return a cleanup function from `setup()` or pass one to `tessar.defer()`.
- If `setup()` throws, its registrations are rolled back and `initialize()` rejects.
- Plugin IDs, tool names and other registrations must be unique per Controller. A duplicate throws `RegistrationConflict`.
- Swap `ScriptedProvider` for a real model, such as `OpenAIChat` from the [quick start](../docs/quick-start.md), when you use the plugin for real.

## When to use a plugin

- **Use Agent options** (`tools`, `instructions`) for what belongs to one agent. A plugin wrapper adds nothing there.
- **Use a plugin** when behavior must run across every execution, needs setup and cleanup, or should be shared between apps: logging, policy, approval, injected context.
- **Use a tool that suspends** when the tool itself needs input from a person. Use a `tool.before` hook when you want to gate tools you did not write. See [Tools](../docs/tools.md).

## How hooks work

Each event has a kind. The kind decides what your handler may return:

- **Notification** (`tool.end`, `text.delta`): watch only. The return value is ignored, and a thrown error is reported as a diagnostic without stopping the run.
- **Transformation** (`context.prepare`, `tool.result`): return a new payload, or nothing to keep it. Payloads are read-only, so copy them as the quickstart does.
- **Decision** (`tool.before`, `turn.decision`): return a decision such as `{ decision: "deny", reason }`, or nothing to abstain.
- **Barrier** (`shutdown`): work that must finish, even when the execution is cancelled.

Import event names from `@tessar/core` as groups (`context`, `tool`, `model`, `stream`, `session`, `thread`) for autocomplete. They are plain strings: `tool.before === "tool.before"`. Handlers run in the order they were registered. Every event, its kind and its payload are listed in [Events and hooks](../reference/events-and-hooks.md).

## Add to the instructions

The quickstart's `context.prepare` hook is the way to give the model extra context on every request: the time, the user's plan, retrieved documents.

- Sections sort by `order` (lower first, missing counts as 0), so position does not depend on which plugin registered first. Put stable content low and content that changes often high.
- Section IDs must be unique in the final instruction. Prefix them with your plugin ID.
- `context.prepare` changes only what is sent to the model. Stored history is never rewritten.

## Block a tool

Return a decision from `tool.before`:

```ts
import { tool, ToolDecision, type Plugin } from "@tessar/core";

const readOnly: Plugin = {
  id: "read-only",
  setup(tessar) {
    tessar.hook(tool.before, event => {
      if (event.payload.tool.name.startsWith("delete_"))
        return ToolDecision.deny("Deleting is turned off in this app.");
    });
  },
};
```

- `deny` skips this one call. The model gets the reason as the tool result, and the run continues. Use `ToolDecision.stop(reason)` to end the whole run instead.
- With several handlers, `deny` and `stop` win: later handlers cannot overturn them. A plain `allow` never replaces an earlier decision.
- A plugin can be a plain object, as here, or a class.

The values each decision event accepts and how they merge are in [Decisions](../reference/decisions.md).

## Ask a person before a tool runs

Register an interruption, then return `context.suspend()` from the decision hook. The run pauses and saves a request that your app shows to a person:

```ts
import {
  defineInterruption, tool, ToolDecision,
  type Plugin, type PluginContext,
} from "@tessar/core";
import { z } from "zod";

const Approval = defineInterruption({
  id: "send-approval:confirm",
  version: 1,
  payloadSchema: z.object({ to: z.string() }),
  responseSchema: z.object({ approved: z.boolean() }),
  resolve: response =>
    response.approved ? ToolDecision.allow() : ToolDecision.deny("The user declined."),
});

class SendApprovalPlugin implements Plugin {
  readonly id = "send-approval";

  setup(tessar: PluginContext): void {
    tessar.interruptions.register(Approval);
    tessar.hook(tool.before, (event, context) => {
      if (event.payload.tool.name !== "send_email") return;
      return context.suspend(Approval, { to: String(event.payload.arguments.to) });
    });
  }
}
```

Answer it with the interrupt's ID:

```ts
const outcome = await agent.generate("Email Ana to say hi.");
if (outcome.status === "suspended" && outcome.interrupt) {
  console.log(outcome.interrupt.payload); // { to: "ana@example.com" }
  for await (const event of agent.resume({
    threadId: outcome.threadId,
    interruptId: outcome.interrupt.id,
    value: { approved: true },
  })) {
    // Handle events as usual.
  }
}
```

- With a Session, call `session.resume({ interruptId, value })` instead.
- An answer that fails `responseSchema` is rejected and the interrupt stays pending.
- Saved interrupts outlive a restart when the Controller has [storage](../integrations/storage.md). Keep the interruption's `id` and `version` stable while interrupts are pending.

[Example plugins](examples.md) has a ready-made `ToolApprovalPlugin` built this way.

## Keep state between turns

Define a state namespace in `setup()`, then read and update it from execution hooks:

```ts
import { tool, type Plugin, type PluginContext } from "@tessar/core";

class CallCounterPlugin implements Plugin {
  readonly id = "call-counter";

  setup(tessar: PluginContext): void {
    const calls = tessar.state.define({
      namespace: "calls",
      schemaVersion: 1,
      initial: { count: 0 },
    });
    tessar.hook(tool.before, (_event, context) => {
      context.state.update(calls, previous => ({ count: previous.count + 1 }));
    });
  }
}
```

The value must be JSON. It is saved with the Thread's checkpoints, so it rewinds and forks with the conversation. [State and checkpoints](../docs/state-and-checkpoints.md) explains what is saved and when.

## Attach and detach at runtime

On an initialized Controller you can change plugins without rebuilding it:

```ts
await controller.plugins.detach("read-only");
await controller.plugins.attach(readOnly);
```

New executions see the change. Executions already running keep the plugins they started with. A plugin that registered the storage backend cannot be detached.

## Next

| Goal | Start here |
| --- | --- |
| Load plugins from a directory or npm | [Package and load plugins](authoring.md) |
| Copy a working plugin | [Example plugins](examples.md) |
| Log every run | [Logger](logger.md) |
| Run tracked external work once (payments, deploys) | [Plugin: effects](../reference/plugin.md#effects) |
| Generate a plugin file | [CLI](../docs/cli.md) |
| Find the event to hook | [Events and hooks](../reference/events-and-hooks.md) |

The full plugin API, including effects, custom events and hook contexts, is in the [Plugin reference](../reference/plugin.md).
