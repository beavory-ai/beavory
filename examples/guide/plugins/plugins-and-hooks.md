---
title: Plugins and hooks
description: What a plugin is, a complete policy plugin, when to use a plugin instead of a tool or your own code, how a hook asks a person first, and where to go next.
---

# Plugins and hooks

A plugin adds behavior to every execution of a [Controller](../docs/controller.md) without changing the Agent: extra context in the instructions, a rule that blocks a tool, an approval step, logging. It is an object with an `id` and a `setup(tessar)` method, where it registers tools, hooks, storage and model providers.

A hook is a function Tessar calls at a named point in a run, such as just before a tool runs. Depending on the point, it can watch, change what passes through, or decide what happens next. Tessar's logger, storage backends, workspace tools and Code Mode are all plugins.

## Quickstart

This plugin tells a support Agent today's date and refuses refunds over $100 before the refund tool runs:

```ts
// support-policy.ts
import {
  Agent, Controller, buildInstruction, context, tool, ToolDecision,
  type Plugin, type PluginContext,
} from "@tessar/core";
import { createTool } from "@tessar/core/tool";
import { OpenAIChat } from "@tessar/openai";
import { z } from "zod";

const MAX_REFUND = 100;

class SupportPolicyPlugin implements Plugin {
  readonly id = "support-policy";

  setup(tessar: PluginContext): void {
    // Add a section to the instructions of every model request.
    tessar.hook(context.prepare, event => ({
      ...event.payload,
      instructions: buildInstruction([
        ...event.payload.instructions.sections,
        { id: "support-policy:date", order: 1000, content: `Today is ${new Date().toDateString()}.` },
      ]),
    }));

    // Decide before a tool runs.
    tessar.hook(tool.before, event => {
      if (event.payload.tool.name === "issue_refund" && Number(event.payload.arguments.amount) > MAX_REFUND)
        return ToolDecision.deny(`Refunds over $${MAX_REFUND} need a manager.`);
    });
  }
}

const issueRefund = createTool({
  name: "issue_refund",
  description: "Refund an amount in dollars on an order.",
  inputSchema: z.object({ orderId: z.string(), amount: z.number() }),
  execute: ({ orderId, amount }) => ({ orderId, refunded: amount }),
});

const agent = new Agent({
  id: "support",
  model: new OpenAIChat({ apiKey: process.env.OPENAI_API_KEY!, model: process.env.OPENAI_MODEL! }),
  instructions: "You handle refunds. Use issue_refund to refund an order.",
  tools: { issueRefund },
});
const controller = new Controller({ id: "support-app", agent, plugins: [new SupportPolicyPlugin()] });

try {
  await controller.initialize();
  const result = await agent.generate("Please refund $250 on order 42.");
  for (const message of result.output)
    for (const part of message.content)
      if (part.type === "text") console.log(part.text); // "I can't refund $250 myself: refunds over $100 need a manager."
} finally {
  await controller.dispose();
}
```

Run it with `node --env-file=.env support-policy.ts`.

- `setup()` runs during `controller.initialize()`, and everything it registered is removed when the Controller is disposed. To release your own resources, return a cleanup function from `setup()` or pass one to `tessar.defer()`.
- What a hook returns depends on its event. `context.prepare` returns a new payload (payloads are read-only, so copy them); it changes only what is sent to the model, never the stored history. `tool.before` returns a decision, or nothing to let the call go on. See [Hook kinds](../reference/plugin.md#hook-kinds).
- `deny` skips this one call: the model gets the reason as the tool result and the run continues. `ToolDecision.stop(reason)` ends the whole run instead.
- Plugin IDs, tool names and other registrations must be unique per Controller; prefix instruction section IDs with your plugin ID.

## When to use a plugin

Use a plugin for behavior that applies to every execution, needs setup and cleanup, or is shared between apps.

| You need | Use |
| --- | --- |
| Tools and instructions for one Agent | The Agent's own `tools` and `instructions`. See [Agents](../docs/agents.md). |
| A function the model calls, including one that asks a person before it acts | A [tool](../docs/tools.md) |
| Check the input or handle the answer of one call in your app | Your own code around `agent.generate()` |
| Context, rules, approvals or logging for every execution, including tools you did not write | A plugin with hooks |

## Ask a person before a tool runs

Instead of refusing large refunds, a decision hook can pause the run until a manager answers. Register an interruption, then return `suspend()` from the hook:

```ts
import { defineInterruption, tool, ToolDecision, type Plugin, type PluginContext } from "@tessar/core";
import { z } from "zod";

const MAX_REFUND = 100;

const RefundApproval = defineInterruption({
  id: "refund-approval:confirm",
  version: 1,
  payloadSchema: z.object({ orderId: z.string(), amount: z.number() }),
  responseSchema: z.object({ approved: z.boolean() }),
  resolve: response => response.approved ? ToolDecision.allow() : ToolDecision.deny("A manager declined the refund."),
});

class RefundApprovalPlugin implements Plugin {
  readonly id = "refund-approval";

  setup(tessar: PluginContext): void {
    tessar.interruptions.register(RefundApproval);
    tessar.hook(tool.before, (event, execution) => {
      const { tool: called, arguments: args } = event.payload;
      if (called.name !== "issue_refund" || Number(args.amount) <= MAX_REFUND) return;
      return execution.suspend(RefundApproval, { orderId: String(args.orderId), amount: Number(args.amount) });
    });
  }
}
```

- `agent.generate()` then returns `status: "suspended"` with `interrupt.payload`, here `{ orderId: "42", amount: 250 }`. Show it to a person and answer with `agent.resume({ threadId, interruptId: interrupt.id, value: { approved: true } })`, or `session.resume({ interruptId, value })` in a Session. Answering works as for a [tool that asks the user](../docs/tools.md#ask-the-user-before-continuing).
- An answer that fails `responseSchema` is rejected, and the interrupt stays pending.
- Pending interrupts survive a restart when the Controller has [storage](../integrations/storage.md). Keep the interruption's `id` and `version` unchanged while interrupts are pending.

[Example plugins](examples.md) has a ready-made `ToolApprovalPlugin` that does this for any tools you name.

## Expand your plugins

| Goal | Start here |
| --- | --- |
| Copy a working plugin: environment context, tool approval, blocking a tool | [Example plugins](examples.md) |
| Log every run | [Logger](logger.md) |
| Load plugins from a directory or npm, or publish one | [Package and load plugins](authoring.md) |
| Attach or detach a plugin while the Controller runs | [Controller: add plugins](../docs/controller.md#add-plugins) |
| Keep plugin state that rewinds and forks with the conversation | [State and checkpoints: plugin state](../docs/state-and-checkpoints.md#plugin-state) |
| Combine several decision hooks | [Decisions](../reference/decisions.md#merge-rule) |
| Run tracked external work once, such as a payment or a deploy | [Plugin reference: effects](../reference/plugin.md#effects) |
| Find the event to hook and the order a run emits them | [Events and hooks](../reference/events-and-hooks.md) |
| Generate a plugin file | [CLI](../docs/cli.md) |
| Test a plugin without a real model | [Reference: Testing](../reference/testing.md) |

The full plugin API, including the setup context, hook contexts and custom events, is in the [Plugin reference](../reference/plugin.md).
