---
title: Plugins and hooks
description: What a plugin is and what it can register, every hook point in a run with what it receives and what its return value does, how plugins combine, and how to block, rewrite or approve actions.
---

# Plugins and hooks

A plugin adds behavior to every execution of a [Controller](../docs/controller.md) without changing the Agent: extra context in the instructions, a rule that blocks a tool, an approval step, a log line for every model call. It is an object with an `id` and a `setup(beavory)` method. In `setup()` it registers what it brings: tools, hooks, state, interruptions, model providers or a storage backend.

A hook is a function Beavory calls at a named point in a run, such as just before a tool runs. Depending on the point, it can watch, change what passes through, or decide what happens next. Beavory keeps its core small and ships everything else this way: the logger, the storage backends, the workspace tools and Code Mode are all plugins built on the same API you use.

## Quickstart

This plugin adds the refund policy to the model's instructions and refuses refunds over $100 before the refund tool runs. The scripted model asks for a $250 refund, so the example runs without an API key and shows exactly what the model received:

```ts
// support-policy.ts
import {
  Agent, Controller, buildInstruction, context, tool, ToolDecision,
  type Plugin, type PluginContext,
} from "@beavory/core";
import { defineTool } from "@beavory/core/tool";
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

const issueRefund = defineTool({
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

To use a real model, replace `MockModel` with a provider such as `OpenAIChat` from the [quick start](../docs/quick-start.md). The plugin does not change.

## When to use a plugin

Use a plugin for behavior that applies to every execution, needs setup and cleanup, or is shared between apps. Use the narrower tool for everything else.

| You need | Use |
| --- | --- |
| Tools and instructions for one Agent | The Agent's own `tools` and `instructions`. See [Agents](../docs/agents.md). |
| A function the model calls, including one that asks a person before it acts | A [tool](../docs/tools.md) |
| Check the input or handle the answer of one call in your app | Your own code around `agent.generate()` |
| Context, rules, approvals or logging for every execution, including tools you did not write | A plugin with hooks |
| The same behavior in several apps, or chosen by the people running your host | A plugin, packaged as in [Package and load plugins](authoring.md) |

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

There is no base class to extend. Pass instances in the Controller's `plugins` option.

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
| `beavory.tools.register(tool)` | A tool every execution can call, under `tool.name` | [Tools](../docs/tools.md) |
| `beavory.hook(event, handler)` | A hook. Returns a function that removes it. | Below |
| `beavory.interruptions.register(definition)` | A question a decision hook can ask a person | [Ask a person before a tool runs](#ask-a-person-before-a-tool-runs) |
| `beavory.state.define(definition)` | JSON state saved with the conversation's checkpoints | [Keep state between turns](#keep-state-between-turns) |
| `beavory.effects.register(definition)` | External work that runs at most once per key within a Thread, even across restarts | [Run external work once](#run-external-work-once) |
| `beavory.models.register(provider)` | A model provider the Agent or a hook can select | [Model provider](../reference/model-provider.md) |
| `beavory.storage.register(backend)` | The Controller's storage backend. Only one per Controller. | [Storage](../integrations/storage.md) |
| `beavory.storage.records` | Independent JSON records on that backend, outside conversation history, typed by `defineRecord` definitions | [Plugin reference](../reference/plugin.md#storagerecords) |
| `beavory.agent.register(agent)` | Another Agent the plugin owns, for example a subagent | [Plugin reference](../reference/plugin.md#agentregister) |
| `beavory.emit(event, payload)` | Dispatches an event, including your own custom events | [Custom events](../reference/plugin.md#custom-events) |
| `beavory.defer(cleanup)` | Work to run when the plugin is disposed | Above |

Every registration has a kind and an ID: the tool name, the interruption ID, the plugin ID and so on. Registering the same kind and ID twice, from one plugin or two, throws `RegistrationConflict`. The Agent's own tools count too, so a plugin cannot register a tool named like one of the Agent's. Prefix IDs with your plugin ID (`support-policy:limit`) to avoid clashes.

A tool registered by a plugin reaches the model under its `name`, next to the Agent's tools, in every execution of the Controller. A registered Agent gets nothing from the parent: no hooks, history or tools. How it runs and what its results mean is up to the plugin; Beavory does not build delegation for you.

## How hooks work

A hook handler receives two arguments: the event and a context. What it may return depends on the event's kind.

```ts
beavory.hook(tool.before, (event, execution) => {
  event.type;            // "tool.before"
  event.payload;         // { tool, toolCallId, toolExecutionId, arguments }
  event.threadId;        // which conversation
  event.streamId;        // which execution
  execution.signal;      // aborted when the execution is cancelled
  execution.state;       // plugin state, see below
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

When a model call fails, `model.error` and then `model.recover` run, and `model.recover` may retry. Session and Thread operations have their own gates: `session.model.before-change`, `session.thread.before-switch`, `thread.before-fork`, `thread.before-rename` and `thread.before-delete`. A fork runs `thread.prepare` with `{ id?, scope, metadata? }`, then `thread.started` for the new Thread and `thread.forked`; its `thread.prepare` may set `id` (when none was given) and `metadata`. The handler cannot tell a fork from a create, so `title`, `instructions` and `messages` it returns are dropped on a fork, which keeps its source's: a plugin that sets a default title at create does not break forks. A changed `scope` fails with `ThreadScopeMismatch`; a changed supplied `id` or any other key fails with `InvalidConfiguration`. Every event, its payload and its context are listed in [Events and hooks](../reference/events-and-hooks.md).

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

## Change what the model sees

`context.prepare` receives the complete request for the next model call: `instructions`, `messages`, `tools`, `model` and `options`. Return a changed copy to change what the model sees. It runs before every model request, so a value you compute there, like the time, stays current through a long run.

### Add instructions

`buildInstruction()` takes sections and sorts them by `order`, lowest first, with a missing `order` counted as 0 and ties broken by ID. Position therefore does not depend on which plugin registered first. Put stable text low and text that changes on every request high, so providers that cache the start of a prompt can reuse it. Section IDs must be unique across the final instruction, and `buildInstruction()` throws `InvalidConfiguration` on a duplicate, so prefix them with your plugin ID.

### Hide tools for some requests

Filter `tools` to take tools away from the model for a request. This plugin hides refunds from users on the free plan:

```ts
import { context, type Plugin } from "@beavory/core";

const planTools: Plugin = {
  id: "plan-tools",
  setup(beavory) {
    beavory.hook(context.prepare, (event, execution) => {
      const plan = (execution.context as { plan?: string } | null)?.plan;
      if (plan !== "free") return;
      return { ...event.payload, tools: event.payload.tools.filter(tool => tool.name !== "issue_refund") };
    });
  },
};
```

You can remove tools but not add them: a request that names a tool nobody registered fails with `UnknownTool`. Changing `model` here fails with `ModelContextIncompatible`; choose models in `model.select` instead. A hidden tool is still registered, so if the model calls it anyway from an earlier turn, `tool.before` is where you refuse it.

### Pass request data to hooks

`agent.generate(input, { context })` and `agent.stream(input, { context })` take a JSON object that every execution and decision hook reads as `execution.context`:

```ts
const result = await agent.generate("Refund order 42.", { context: { plan: "free", userId: "u-7" } });
```

Use it for facts your app knows and the model should not decide: the user's plan, their locale, a request ID. Give the Agent a `contextSchema` (a Zod schema) to check it: an invalid value rejects the call with `InvalidData` before anything runs, and hooks see the parsed value, defaults included. Without a schema any plain JSON object is accepted, and `execution.context` is `null` when no context was passed.

The context is saved in the checkpoint while the execution lives, so a resume or recovery, even in a new process, sees it without passing it again. Pass `context` to a continuation to replace it. It is not part of the conversation, but it is not transient either: every checkpoint the execution writes stores it, and they stay in the Thread's history (`listCheckpoints`, `getCheckpoint` and the HTTP checkpoint routes) until the Thread is deleted, and in the database until you `purge()` it. Only the `Terminal` checkpoint has `execution: null`. Do not put secrets in it. Hooks that run while the execution ends, such as `turn.end`, `tool.end` and `stream.end`, and `stream.error` handlers still see it.

### What context.prepare does not change

`context.prepare` changes only the request. The stored conversation stays as it was, so a section you add is not in the history and the next request starts from the original again. To change what is stored, use `message.prepare` for messages or `tool.result` for tool results.

## Handle input before the model sees it

`input.prepare` runs once when new input arrives, before it is stored and before the execution starts. Return one of the `InputDecision` helpers:

```ts
import { AssistantMessage, MessageCodec, input, InputDecision, type Plugin } from "@beavory/core";

const slashCommands: Plugin = {
  id: "slash-commands",
  setup(beavory) {
    beavory.hook(input.prepare, event => {
      const first = event.payload.messages[0]?.content[0];
      if (first?.type === "text" && first.text === "/help")
        return InputDecision.handled({
          output: [MessageCodec.encode(new AssistantMessage("Commands: /help, /reset"))],
        });
    });
  },
};
```

- `InputDecision.handled({ output })` answers without calling the model. The execution completes with `output`, which is stored; the input itself is not.
- `InputDecision.continue(messages)` replaces the input, for example to strip a prefix or attach metadata. What you return is what gets stored.
- `InputDecision.reject(error)` refuses the input. `agent.generate()` throws the error, built from the `ErrorInfo` you pass (use `errorInfo(new BeavoryError(code, message, { source: "application" }))`), and nothing is stored.
- Returning nothing keeps the input unchanged.

## Block or change a tool call

Each tool call passes three hooks: `tool.prepare` may rewrite its arguments, `tool.before` decides whether it runs, and `tool.result` may rewrite what comes back. All three see tools you did not write, including tools from other plugins.

### Rewrite arguments with tool.prepare

The payload is `{ tool, toolCallId, toolExecutionId, arguments }`. Return a copy with new `arguments` to change what the tool receives:

```ts
import { tool, type Plugin } from "@beavory/core";

const MAX_PAGE_SIZE = 50;

const pageLimit: Plugin = {
  id: "page-limit",
  setup(beavory) {
    beavory.hook(tool.prepare, event => {
      const limit = Number(event.payload.arguments.limit);
      if (event.payload.tool.name !== "search_orders" || !(limit > MAX_PAGE_SIZE)) return;
      return { ...event.payload, arguments: { ...event.payload.arguments, limit: MAX_PAGE_SIZE } };
    });
  },
};
```

The new arguments are stored on the call, then checked against the tool's `inputSchema`. Arguments that fail the schema never reach `tool.before` or the tool: the model gets `Tool failed:` followed by the validation errors as the result and can try again.

### Decide with tool.before

`tool.before` gets the same payload after the arguments passed the schema. `arguments` is still the JSON the model sent, not the parsed input, so schema defaults and transforms are not applied yet. Return one of:

| Return | What happens |
| --- | --- |
| Nothing, or `ToolDecision.allow()` | The call runs, unless another handler decides otherwise. |
| `ToolDecision.deny(reason)` | The call is skipped. The model gets `reason` as the tool result and the run continues. `tool.start` does not fire; `tool.end` fires with `status: "denied"`. |
| `ToolDecision.stop(reason)` | The whole execution ends with status `"stopped"`. `stream.end` carries `reason`; open tool calls are closed with an `Execution stopped` result. |
| `execution.suspend(definition, payload?)` | The execution pauses until a person answers. Pass a payload only when the definition has a `payloadSchema`. See the next section. |

Write the `deny` reason for the model, not for a log: it reads it and decides what to say next. Say what happened and what it may do instead, as the quickstart does. After a `stop`, `agent.generate()` resolves with `status: "stopped"` and the reason in `result.reason`; `stream.end` carries the same outcome when you stream.

### Rewrite results with tool.result

`tool.result` receives the tool message that will be stored and sent to the model. Return a new one to redact or shorten it:

```ts
import { tool, type Plugin } from "@beavory/core";

const redactEmails: Plugin = {
  id: "redact-emails",
  setup(beavory) {
    beavory.hook(tool.result, event => ({
      ...event.payload,
      content: event.payload.content.map(part =>
        part.type === "text" ? { ...part, text: part.text.replace(/\S+@\S+/g, "[email]") } : part),
    }));
  },
};
```

Unlike `context.prepare`, this changes the stored history: the model and every later reader see the rewritten result. The returned message must keep `role: "tool"` and the same `toolCallId`, or the run fails with `InvalidMessage`. `tool.result` runs for denied and failed calls too, so check `event.payload` before assuming a successful result. Structured results arrive as `data` parts, not text.

To only observe results, use the `tool.end` notification. It carries `status` (`succeeded`, `failed` or `denied`), the result and, for a failure, `error`.

## Ask a person before a tool runs

Instead of refusing, a decision hook can pause the run until a person answers. Define an interruption that says what you ask and what answer you expect, register it, and return `execution.suspend()` from the hook:

```ts
import { defineInterruption, tool, ToolDecision, type Plugin, type PluginContext } from "@beavory/core";
import { z } from "zod";

const MAX_REFUND = 100;

const RefundApproval = defineInterruption({
  id: "refund-approval:confirm",
  version: 1,
  payloadSchema: z.object({ orderId: z.string(), amount: z.number() }),
  responseSchema: z.object({ approved: z.boolean() }),
  resolve: response => response.approved
    ? ToolDecision.allow()
    : ToolDecision.deny("A manager declined the refund."),
});

class RefundApprovalPlugin implements Plugin {
  readonly id = "refund-approval";

  setup(beavory: PluginContext): void {
    beavory.interruptions.register(RefundApproval);
    beavory.hook(tool.before, (event, execution) => {
      const { tool: called, arguments: args } = event.payload;
      if (called.name !== "issue_refund" || Number(args.amount) <= MAX_REFUND) return;
      return execution.suspend(RefundApproval, { orderId: String(args.orderId), amount: Number(args.amount) });
    });
  }
}
```

Then answer it from your app:

```ts
const outcome = await agent.generate("Please refund $250 on order 42.");
if (outcome.status === "suspended" && outcome.interrupt?.definitionId === "refund-approval:confirm") {
  console.log(outcome.interrupt.payload); // { orderId: "42", amount: 250 }
  for await (const event of agent.stream({ resume: { interrupt: outcome.interrupt, value: { approved: true } } })) {
    if (event.type === "stream.end") console.log(event.payload.status); // "completed"
  }
}
```

What happens:

1. `suspend()` checks the payload against `payloadSchema` and saves a pending interrupt with it (without `payloadSchema` the payload is `null` and `suspend(definition)` takes none). The interrupt also carries `responseJsonSchema`, the JSON Schema of the answer, so a client can build a form without knowing your plugin. The execution ends with status `"suspended"` and nothing has run.
2. `{ resume }` checks the answer against `responseSchema` and passes it to `resolve`, which turns it into the decision the hook would have returned. Here, `allow` runs the refund and `deny` gives the model the reason.
3. The decision chain continues with the next handler. The handler that suspended does not run again for this call.

Things to know:

- In a Session, answer with `session.resume({ interrupt, value })`. An answer that fails `responseSchema` is rejected with `InvalidData` and the interrupt stays pending, so the person can try again. Answering twice throws `AlreadyResumed`.
- `resolve` must be deterministic and must not return `suspend`; a `resolve` that throws rejects the answer with `InvalidData`.
- Pending interrupts survive a restart when the Controller has persistent [storage](../integrations/storage.md). Keep the interruption's `id` and `version`, and the plugin's `id`, unchanged while interrupts are pending; resuming under another version fails with `ResumeIncompatible`.
- `stream.before`, `turn.decision`, `model.select` and `model.recover` can suspend the same way.

A tool can also pause itself with `context.suspend()`, a `payloadSchema` and a `responseSchema`; see [Tools](../docs/tools.md). Ask in a hook when the rule is about tools you did not write or applies to many tools; ask in the tool when the question is part of what the tool does. [Example plugins](examples.md) has a ready-made `ToolApprovalPlugin` that guards any tools you name.

### Type plugin tools and interruptions

An Agent's types list its own tools; tools and interruptions that a plugin registers at run time are unknown to them. Declare them in core's `ToolMap` and `InterruptionMap`, and the capability kinds a plugin registers in `CapabilityMap`, in the plugin package beside their definitions, so every typed Agent of an application that imports the plugin lists them, and the application writes nothing:

```ts
declare module "@beavory/core" {
  interface InterruptionMap {
    "refund-approval:confirm": typeof RefundApproval; // the interruption's id
  }
  interface ToolMap {
    lookup_order: typeof lookupOrder; // the name the plugin registers the tool under
  }
  interface CapabilityMap {
    "order-index": OrderIndex; // the kind passed to beavory.registry.register
  }
}
```

An `InterruptionMap` entry adds a `kind: "decision"` member to `InterruptOf<typeof agent>`, typed from the definition's `payloadSchema` and `responseSchema`, so the example above narrows `outcome.interrupt` and checks the answer. Name capability kinds with your plugin's namespace (for example `myplugin.search`): core already declares `tool`, `state`, `agent` and `record`, and two packages declaring the same key conflict. A `CapabilityMap` entry types `beavory.registry.register(kind, id, value)` and the hooks' `context.registry.get(kind, id)` and `list(kind)` for that kind, with no type arguments; a kind without an entry is `unknown`, so narrow it yourself. A `ToolMap` entry adds the tool to the state's `tools` and the `tool.*` events, and to `InterruptOf` when it has a `responseSchema`. Declaration merging is global to a program: every typed Agent lists the entries, whether or not its Controller attaches the plugin, and two packages that declare the same key conflict at compile time. An interruption or tool without an entry still works at run time, but the Agent's types do not list it, so a typed Agent cannot answer it: declare an entry for each interruption your plugin can suspend with. A provider plugin declares the request options of its provider ID in `ModelOptionsMap` the same way, which types `modelOptions` for `"providerId/modelId"` selections ([ModelOptionsMap](../reference/model-provider.md#modeloptionsmap)).

## Order between plugins

Handlers for one event run in a fixed order: plugins in the order of the Controller's `plugins` array, and inside a plugin in the order it registered them. A plugin attached later with `controller.plugins.attach()` comes after all of them.

How the results combine depends on the kind:

- **Transformations** form a chain. Each handler receives the payload as the previous one returned it, so the last plugin has the last word.
- **Decisions** merge one by one. `deny` and `stop` are final: the chain ends and later handlers are not called. `suspend` also ends the chain. A plain `allow` never replaces an earlier decision, so a permissive plugin cannot overturn a strict one. Otherwise the latest decision wins, and returning nothing abstains.
- **Notifications and barriers** all run. Their order matters only for side effects.

For example, with three plugins on `tool.before`, where the first allows, the second denies and the third would allow, the first two are called and the call is denied. The third never runs.

The handlers are fixed when an execution starts. Attaching or detaching a plugin affects the next execution, and a resumed or recovered execution consults only the handlers it started with. So a `model.recover` handler must be attached before the execution it should recover begins. Instruction sections sort by `order`, not by plugin order. The values each decision event accepts are listed in [Decisions](../reference/decisions.md).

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

## Control the loop

### Run another turn or stop with turn.decision

After every turn, `turn.decision` receives `{ turnId, hadTools }`. By default the run continues when the model called tools and completes when it did not. `TurnDecision.continue()` forces another turn even without tool calls, for example to make the model check its own answer. `TurnDecision.stop(reason)` ends the execution as `"stopped"`. Agent `limits` (`maxTurns`, `maxModelAttempts`, `maxToolCalls`) still apply and end the execution as `"stopped"` when reached.

### Retry failed model calls with model.recover

When a model call fails, `model.recover` receives `{ attemptId, error }`. Return `{ decision: "retry" }` to call the model again, `{ decision: "deny" }` or nothing to let the error fail the execution:

```ts
import { model, type Plugin } from "@beavory/core";

const MAX_RETRIES = 2;
const HTTP_TOO_MANY_REQUESTS = 429;

const retryRateLimits: Plugin = {
  id: "retry-rate-limits",
  setup(beavory) {
    const retries = new Map<string, number>();
    beavory.hook(model.recover, event => {
      const { error } = event.payload;
      const count = (retries.get(event.streamId!) ?? 0) + 1;
      retries.set(event.streamId!, count);
      if (error.source === "provider" && error.details?.status === HTTP_TOO_MANY_REQUESTS && count <= MAX_RETRIES)
        return { decision: "retry" };
    });
  },
};
```

Decide from `error.code`, `error.source` and `error.details` (for an HTTP error from the OpenAI SDK, `details.status` holds the status code); `error.retryable` is `true` for an error with HTTP status 408, 429 or 500 and above, such as an OpenAI SDK error, and for an error that sets `retryable` itself (see [ErrorInfo](../reference/errors.md#errorinfo)). Every retry counts against `maxModelAttempts`. Wait before retrying yourself if the provider needs it.

### Choose the model with model.select

`model.select` runs before each model request with `{ model }`, the model the execution would use. Return `{ decision: "select", model: { providerId, modelId } }` to use another model from a provider registered on the Controller, for example a cheaper model for short follow-up turns. The selected model becomes the execution's model from that request on: `context.prepare` sees it, and later `model.select` calls receive it as `model`.

## Keep state between turns

Hooks are functions, so a variable in your plugin is shared by every conversation at once. For values that belong to one conversation, define plugin state in `setup()` and read and update it from execution hooks:

```ts
import { tool, type Plugin, type PluginContext } from "@beavory/core";
import { z } from "zod";

const MAX_REFUNDS_PER_CONVERSATION = 3;

class RefundCounterPlugin implements Plugin {
  readonly id = "refund-counter";

  setup(beavory: PluginContext): void {
    const refunds = beavory.state.define({
      namespace: "refunds",
      version: 1,
      schema: z.object({ count: z.number().int() }),
      initial: { count: 0 },
    });
    beavory.hook(tool.before, (event, execution) => {
      if (event.payload.tool.name !== "issue_refund") return;
      const { count } = execution.state.get(refunds);
      if (count >= MAX_REFUNDS_PER_CONVERSATION)
        return { decision: "deny", reason: "This conversation has reached its refund limit." };
      execution.state.update(refunds, { count: count + 1 });
    });
  }
}
```

- State belongs to the Thread. Two refunds in one conversation see `count` 0, then 1. A new conversation, including each `agent.generate()` call without a Session, starts from `initial`.
- It is saved with the Thread's checkpoints, so it rewinds and forks with the conversation. The `schema` gives the value its type; `update()` parses each value with it and stores the parsed value, which must be JSON. A value that does not match throws `InvalidData` (`details.target: "state"`).
- It is available in transformation and decision hooks and in `turn.start`. Notifications and tools do not get it.
- When you change the shape, raise `version` and add `migrate` to read older data; without it, older data fails with `PluginStateIncompatible`. A schema changed without a new `version` makes reads of older data fail with `InvalidData`.

[State and checkpoints](../docs/state-and-checkpoints.md) explains what is saved and when. For data that should not rewind with a conversation, such as an audit trail, use `beavory.storage.records`.

## Gate Session and Thread operations

The operation gates are decision hooks for actions your app or a client takes outside a run: changing a Session's model, switching, forking, renaming or deleting a Thread. They accept `allow` and `deny`. A denial throws `OperationDenied` with your reason to the caller:

```ts
import { thread, type Plugin } from "@beavory/core";

const keepThreads: Plugin = {
  id: "keep-threads",
  setup(beavory) {
    beavory.hook(thread.beforeDelete, () => ({ decision: "deny", reason: "Threads are kept for audits." }));
  },
};
// await session.thread.delete("t-1") → throws OperationDenied: Threads are kept for audits.
```

The context of these hooks has `session` or `thread`, and the payload says which Thread and what change. Use them for rules about data, not for authentication: who may call the operation at all is your server's job.

## Run external work once

A tool or hook that charges a card or starts a deploy must not do it twice if the process restarts halfway. Register the work as an effect with `defineEffect()` and run it with `context.effects.execute(definition, input, { key })`. Beavory saves that it started, saves the result in the Thread's checkpoints, and returns the saved result for the same key instead of running again, in this stream or any later one on the same Thread. Keys are once per Thread: to avoid duplicates across Threads, pass `key` or `operationId` to the external service as its own idempotency key. If it cannot know whether the work finished, it asks your `reconcile` function. The [Plugin reference](../reference/plugin.md#effects) shows a complete deploy plugin.

## Add and remove plugins while running

On an initialized Controller you can change plugins without rebuilding it:

```ts
await controller.plugins.detach("read-only");
await controller.plugins.attach(readOnly);
```

`attach()` runs `setup()` and `detach()` runs the cleanups. New executions see the change; running ones keep the plugins they started with, and a detached plugin's cleanups wait for them. The plugin that registered the storage backend cannot be detached while the Controller is ready.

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

## Test a plugin

Pass a `MockModel` from `@beavory/core/testing` as your Agent's model, as the example above does. It runs without an API key, so you can assert what the model received (`model.calls`) and what the run returned. See [Reference: Testing](../reference/testing.md).

## Related

| Goal | Start here |
| --- | --- |
| Copy a working plugin: environment context, tool approval, blocking a tool | [Example plugins](examples.md) |
| Log every run | [Logger](logger.md) |
| Load plugins from a directory or npm, or publish one | [Package and load plugins](authoring.md) |
| See every event, its payload and its kind | [Events and hooks](../reference/events-and-hooks.md) |
| See every decision value and the merge rule | [Decisions](../reference/decisions.md) |
| Generate a plugin file | [CLI](../docs/cli.md) |

The full plugin API, including the setup context, hook contexts, effects, custom events and `PluginManager`, is in the [Plugin reference](../reference/plugin.md).
