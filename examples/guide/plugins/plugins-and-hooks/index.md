---
title: Plugins overview
description: "What a plugin is, a first plugin, and what it can register."
---
# Plugins overview

A plugin adds behavior to every execution of a [Controller](../../docs/controller.md) without changing the Agent: extra context in the instructions, a rule that blocks a tool, an approval step, a log line for every model call. It is an object with an `id` and a `setup(beavory)` method. In `setup()` it registers what it brings: tools, hooks, state, interruptions, model providers or a storage backend.

A hook is a function Beavory calls at a named point in a run, such as just before a tool runs. Depending on the point, it can watch, change what passes through, or decide what happens next. Beavory keeps its core small and ships everything else this way: the logger, the storage backends, the workspace tools and Code Mode are all plugins built on the same API you use.

## Quickstart

This plugin adds the refund policy to the model's instructions and refuses refunds over $100 before the refund tool runs. The scripted model asks for a $250 refund, so the example runs without an API key and shows exactly what the model received:

```ts
// support-policy.ts
import {
  Agent, Controller, buildInstruction, context, tool, ToolDecision,
  type Plugin, type PluginContext,
} from "@beavory/core";
import { createTool } from "@beavory/core/tool";
import { MockModel } from "@beavory/core/testing";
import { z } from "zod";

const MAX_REFUND = 100;

class SupportPolicyPlugin implements Plugin {
  readonly id = "support-policy";

  setup(beavory: PluginContext): void {
    // Add a section to the instructions of every model request.
    beavory.hook(context.prepare, event => ({
      ...event.payload,
      instructions: buildInstruction([
        ...event.payload.instructions.sections,
        { id: "support-policy:limit", order: 1000, content: `Refunds over $${MAX_REFUND} need a manager.` },
      ]),
    }));

    // Decide before a tool runs.
    beavory.hook(tool.before, event => {
      const { tool: called, arguments: args } = event.payload;
      if (called.name === "issue_refund" && Number(args.amount) > MAX_REFUND)
        return ToolDecision.deny(`Refunds over $${MAX_REFUND} need a manager. Nothing was refunded.`);
    });
  }
}

const issueRefund = createTool({
  name: "issue_refund",
  description: "Refund an amount in dollars on an order.",
  inputSchema: z.object({ orderId: z.string(), amount: z.number() }),
  execute: ({ orderId, amount }) => ({ orderId, refunded: amount }),
});

// The scripted model asks for a $250 refund, then answers.
const model = new MockModel([
  { toolCalls: [{ name: "issue_refund", input: { orderId: "42", amount: 250 } }] },
  { text: "I can't refund $250 myself. I've asked a manager to look at order 42." },
]);

const agent = new Agent({
  id: "support",
  model,
  instructions: "You handle refunds. Use issue_refund to refund an order.",
  tools: { issue_refund: issueRefund },
});
const controller = new Controller({ id: "support-app", agent, plugins: [new SupportPolicyPlugin()] });

try {
  await controller.initialize();
  const result = await agent.generate("Please refund $250 on order 42.");

  console.log(model.calls[0]!.instructions.sections.map(section => section.content));
  console.log(JSON.stringify(model.calls[1]!.messages.at(-1)!.content));
  for (const message of result.messages)
    if (message.role === "assistant")
      for (const part of message.content)
        if (part.type === "text") console.log(part.text);
} finally {
  await controller.dispose();
}
```

Run it with `node support-policy.ts`:

```text
[
  'You handle refunds. Use issue_refund to refund an order.',
  'Refunds over $100 need a manager.'
]
[{"type":"text","text":"Refunds over $100 need a manager. Nothing was refunded."}]
I can't refund $250 myself. I've asked a manager to look at order 42.
```

Here is what happened:

1. `controller.initialize()` called `setup()`, which registered two hooks. Nothing else in the app knows about them.
2. Before the first model request, the `context.prepare` hook appended a section to the instructions. The model saw the Agent's own instructions and the policy line, in that order.
3. The model asked for `issue_refund` with `amount: 250`. The `tool.before` hook returned a denial, so the tool never ran. The reason became the tool result, which is the last message of the second model request.
4. The run went on: the model read the denial and answered the customer. `result.status` is `"completed"`.

To use a real model, replace `MockModel` with a provider such as `OpenAIChat` from the [quick start](../../docs/quick-start.md). The plugin does not change.

## When to use a plugin

Use a plugin for behavior that applies to every execution, needs setup and cleanup, or is shared between apps. Use the narrower tool for everything else.

| You need | Use |
| --- | --- |
| Tools and instructions for one Agent | The Agent's own `tools` and `instructions`. See [Agents](../../docs/agents/index.md). |
| A function the model calls, including one that asks a person before it acts | A [tool](../../docs/agents/tools.md) |
| Check the input or handle the answer of one call in your app | Your own code around `agent.generate()` |
| Context, rules, approvals or logging for every execution, including tools you did not write | A plugin with hooks |
| The same behavior in several apps, or chosen by the people running your host | A plugin, packaged as in [Package and load plugins](../authoring.md) |

A plugin is not a security boundary. Its hooks run in your process with full access to everything the Controller has. Load only plugins you trust.

## Write a plugin

A plugin is any object with a non-empty `id` and a `setup()` method. A class, as in the quickstart, is convenient when the plugin takes options; a plain object works as well:

```ts
import { tool, ToolDecision, type Plugin } from "@beavory/core";

const readOnly: Plugin = {
  id: "read-only",
  setup(beavory) {
    beavory.hook(tool.before, event => {
      if (event.payload.tool.name.startsWith("delete_"))
        return ToolDecision.deny("Deleting is turned off in this app.");
    });
  },
};
```

There is no base class to extend. Pass instances in the Controller's `plugins` option. To write a complete plugin step by step, follow [Build a plugin](build.md).

### Setup and cleanup

`setup()` runs once per Controller, during `controller.initialize()`, in the order of the `plugins` array. It may be `async`: the next plugin waits for it. Everything it registers belongs to the plugin and is removed when the plugin is detached or the Controller is disposed.

To release your own resources, such as a database pool or a timer, return a cleanup function from `setup()` or pass one to `beavory.defer()`:

```ts
import type { Plugin, PluginContext } from "@beavory/core";

class HeartbeatPlugin implements Plugin {
  readonly id = "heartbeat";

  setup(beavory: PluginContext): () => void {
    const timer = setInterval(() => console.log("alive"), 60_000);
    beavory.defer(() => console.log("heartbeat stopped"));
    return () => clearInterval(timer);
  }
}
```

- Cleanups run in reverse order of registration, and plugins are disposed in reverse order of the `plugins` array. A cleanup that throws is reported as a diagnostic; the others still run.
- If `setup()` throws, everything it registered so far is rolled back, its cleanups run, and `initialize()` rejects with the error after disposing the plugins set up before it.
- An execution that is already running keeps the plugin's registrations until it ends. Cleanup waits for it, so a tool is never removed under a running call.

### What a plugin can register

Everything goes through the `beavory` argument of `setup()`:

| Call | What it adds | Read more |
| --- | --- | --- |
| `beavory.tools.register(tool)` | A tool every execution can call, under `tool.name` | [Tools](../../docs/agents/tools.md) |
| `beavory.hook(event, handler)` | A hook. Returns a function that removes it. | [Hooks](hooks.md) |
| `beavory.interruptions.register(definition)` | A question a decision hook can ask a person | [Ask a person before a tool runs](suspend-and-resume.md#ask-a-person-before-a-tool-runs) |
| `beavory.state.define(definition)` | JSON state saved with the conversation's checkpoints | [Keep state between turns](state.md) |
| `beavory.effects.register(definition)` | External work that runs at most once per key within a Thread, even across restarts | [Run external work once](state.md#effects) |
| `beavory.models.register(provider)` | A model provider the Agent or a hook can select | [Bring a model provider](extend.md#bring-a-model-provider) |
| `beavory.storage.register(backend)` | The Controller's storage backend. Only one per Controller. | [Bring a database](extend.md#bring-a-database) |
| `beavory.storage.records` | Independent JSON records on that backend, outside conversation history, typed by `defineRecord` definitions | [Remember facts across conversations](state.md#remember-facts-across-conversations) |
| `beavory.agent.register(agent)` | Another Agent the plugin owns, for example a subagent | [Bring another Agent](extend.md#bring-another-agent) |
| `beavory.emit(event, payload)` | Dispatches an event, including your own custom events | [Announce that something happened](extend.md#announce-that-something-happened) |
| `beavory.registry.register(kind, id, value)` | A service other plugins can use | [Share a service](extend.md#share-a-service) |
| `beavory.defer(cleanup)` | Work to run when the plugin is disposed | Above |

Every registration has a kind and an ID: the tool name, the interruption ID, the plugin ID and so on. Registering the same kind and ID twice, from one plugin or two, throws `RegistrationConflict`. The Agent's own tools count too, so a plugin cannot register a tool named like one of the Agent's. Prefix IDs with your plugin ID (`support-policy:limit`) to avoid clashes.

A tool registered by a plugin reaches the model under its `name`, next to the Agent's tools, in every execution of the Controller. A registered Agent gets nothing from the parent: no hooks, history or tools. How it runs and what its results mean is up to the plugin; Beavory does not build delegation for you.

## Choosing where behavior goes

| You want to | Use | Why |
| --- | --- | --- |
| Refuse one kind of tool call | `tool.before` with `deny` | The model learns why and continues |
| End the run on a rule | `tool.before` or `turn.decision` with `stop` | Stops before anything else runs |
| Ask a person about tools you did not write | `tool.before` with `suspend` | Works for any tool, saved across restarts |
| Ask a person as part of what a tool does | `context.suspend()` in the tool | The question belongs to the tool |
| Add context the model needs every turn | `context.prepare` | Not stored, recomputed each request |
| Change stored tool results | `tool.result` | The model and history see the new result |
| Answer some input without the model | `input.prepare` with `handled` | No model call, output stored |
| Count or limit per conversation | Plugin state | Rewinds and forks with the Thread |
| Log or measure | Notifications | Cannot break the run |

## Attach and test plugins

Plugins can change while your application runs, and you can test one without an API key.

### Add and remove plugins while running

On an initialized Controller you can change plugins without rebuilding it:

```ts
await controller.plugins.detach("read-only");
await controller.plugins.attach(readOnly);
```

`attach()` runs `setup()` and `detach()` runs the cleanups. New executions see the change; running ones keep the plugins they started with, and a detached plugin's cleanups wait for them. The plugin that registered the storage backend cannot be detached while the Controller is ready.

### Test a plugin

Pass a `MockModel` from `@beavory/core/testing` as your Agent's model, as the [quickstart](#quickstart) does. It runs without an API key, so you can assert what the model received (`model.calls`) and what the run returned. See [Reference: Testing](../../reference/testing.md).

## In this section

| Page | What it covers |
| --- | --- |
| [Build a plugin](build.md) | Write a real plugin step by step, with tests. |
| [Hooks](hooks.md) | Change prompts, block tool calls, control the loop and guard Sessions. |
| [Suspend and resume](suspend-and-resume.md) | Ask a person before any tool runs, from a hook. |
| [State and effects](state.md) | Let a plugin remember values, and run outside work only once. |
| [Agents, models and storage](extend.md) | Bring an Agent, a model provider or a database in a plugin, and let plugins work together. |

## Related

| Goal | Start here |
| --- | --- |
| Log every run | [Logger](../logger.md) |
| Load plugins from a directory or npm, or publish one | [Package and load plugins](../authoring.md) |
| See every event, its payload and its kind | [Events and hooks](../../reference/events-and-hooks.md) |
| See every decision value and the merge rule | [Decisions](../../reference/decisions.md) |
| Generate a plugin file | [CLI](../../docs/cli.md) |

The full plugin API, including the setup context, hook contexts, effects, custom events and `PluginManager`, is in the [Plugin reference](../../reference/plugin.md).
