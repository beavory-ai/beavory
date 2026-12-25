---
title: Suspend and resume
description: "Ask a person before any tool runs, from a hook."
---

# Suspend and resume

A tool can ask a person by itself, but only if you wrote it. A plugin can ask before any tool.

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
- Pending interrupts survive a restart when the Controller has persistent [storage](../../integrations/storage.md). Keep the interruption's `id` and `version`, and the plugin's `id`, unchanged while interrupts are pending; resuming under another version fails with `ResumeIncompatible`.
- `stream.before`, `turn.decision`, `model.select` and `model.recover` can suspend the same way.

A tool can also pause itself with `context.suspend()`, a `payloadSchema` and a `responseSchema`; see [Tools](../../docs/agents/tools/index.md). Ask in a hook when the rule is about tools you did not write or applies to many tools; ask in the tool when the question is part of what the tool does. [Example plugins](../examples.md) has a ready-made `ToolApprovalPlugin` that guards any tools you name.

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

An `InterruptionMap` entry adds a `kind: "decision"` member to `InterruptOf<typeof agent>`, typed from the definition's `payloadSchema` and `responseSchema`, so the example above narrows `outcome.interrupt` and checks the answer. Name capability kinds with your plugin's namespace (for example `myplugin.search`): core already declares `tool`, `state`, `agent` and `record`, and two packages declaring the same key conflict. A `CapabilityMap` entry types `beavory.registry.register(kind, id, value)` and the hooks' `context.registry.get(kind, id)` and `list(kind)` for that kind, with no type arguments; a kind without an entry is `unknown`, so narrow it yourself. A `ToolMap` entry adds the tool to the state's `tools` and the `tool.*` events, and to `InterruptOf` when it has a `responseSchema`. Declaration merging is global to a program: every typed Agent lists the entries, whether or not its Controller attaches the plugin, and two packages that declare the same key conflict at compile time. An interruption or tool without an entry still works at run time, but the Agent's types do not list it, so a typed Agent cannot answer it: declare an entry for each interruption your plugin can suspend with. A provider plugin declares the request options of its provider ID in `ModelOptionsMap` the same way, which types `modelOptions` for `"providerId/modelId"` selections ([ModelOptionsMap](../../reference/model-provider.md#modeloptionsmap)).
