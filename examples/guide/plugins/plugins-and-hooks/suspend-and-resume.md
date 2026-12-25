---
title: Suspend and resume
description: "Ask a person before any tool runs, from a hook."
---

# Suspend and resume

A tool can ask a person by itself, but only if you wrote it. A plugin can ask before any tool.

## Ask a person before a tool runs

Instead of refusing, a decision hook can pause the run until a person answers. This plugin does it for the tools you name, so you can copy it as it is:

```ts
// tool-approval.ts
import { defineInterruption, tool, ToolDecision, type Plugin, type PluginContext } from "@beavory/core";
import { z } from "zod";

const PLUGIN_ID = "tool-approval";
const APPROVAL_ID = `${PLUGIN_ID}:confirm`;
const INTERRUPTION_VERSION = 1;
const APPROVAL_RESPONSE = z.object({ approved: z.boolean() }).strict();

const approval = defineInterruption({
  id: APPROVAL_ID,
  version: INTERRUPTION_VERSION,
  payloadSchema: z.object({ toolName: z.string(), arguments: z.record(z.string(), z.json()) }),
  responseSchema: APPROVAL_RESPONSE,
  resolve: response => response.approved
    ? ToolDecision.allow()
    : ToolDecision.deny("The user declined this action."),
});

// Lists the interruption in every typed Agent's interrupts, so `resume` takes `{ approved }` for it.
declare module "@beavory/core" {
  interface InterruptionMap {
    [APPROVAL_ID]: typeof approval;
  }
}

export class ToolApprovalPlugin implements Plugin {
  readonly id = PLUGIN_ID;
  readonly configurationId: string;
  private readonly tools: ReadonlySet<string>;

  constructor(toolNames: readonly string[]) {
    this.tools = new Set(toolNames);
    this.configurationId = JSON.stringify([...this.tools].sort());
  }

  setup(beavory: PluginContext): void {
    beavory.interruptions.register(approval);
    beavory.hook(tool.before, (event, execution) => {
      if (!this.tools.has(event.payload.tool.name)) return;
      return execution.suspend(approval, {
        toolName: event.payload.tool.name,
        arguments: event.payload.arguments as Record<string, z.core.util.JSONType>,
      });
    });
  }
}
```

It defines an interruption, which says what you ask and what answer you accept, registers it, and returns `execution.suspend()` from the hook. Use it on tools that act on the outside world, then answer from your app:

```ts
const controller = new Controller({
  id: "mail",
  agent,
  plugins: [new ToolApprovalPlugin(["send_email", "delete_document"])],
});
await controller.initialize();

const outcome = await agent.generate("Email Ana to say hi.");
if (outcome.interrupt?.definitionId === "tool-approval:confirm") {
  console.log(outcome.interrupt.payload); // { toolName: "send_email", arguments: { to: "ana@example.com", body: "Hi!" } }
  const approved = true; // from your UI
  const done = await agent.generate({ resume: { interrupt: outcome.interrupt, value: { approved } } });
  console.log(done.status); // "completed"
}
```

What happens:

1. `suspend()` checks the payload against `payloadSchema` and saves a pending interrupt with it (without `payloadSchema` the payload is `null` and `suspend(definition)` takes none). The interrupt also carries `responseJsonSchema`, the JSON Schema of the answer, so a client can build a form without knowing your plugin. The execution ends with status `"suspended"` and nothing has run.
2. `{ resume }` checks the answer against `responseSchema` and passes it to `resolve`, which turns it into the decision the hook would have returned. Here, `allow` runs the tool and `deny` gives the model the reason.
3. The decision chain continues with the next handler. The handler that suspended does not run again for this call.

Things to know:

- Collect the answer from a person. A model that can approve its own calls makes the approval useless.
- The plugin sets `configurationId` from its tool list. If you restart with another list, questions asked under the old one fail to resume with `ResumeIncompatible`, so change the list when nothing is pending.
- The hook does not see tools called inside a Code Mode script. Use Code Mode's [`requireApproval`](../code-mode/suspend-and-resume.md#require-approval-for-some-calls) for those.
- In a Session, answer with `session.resume({ interrupt, value })`. An answer that fails `responseSchema` is rejected with `InvalidData` and the interrupt stays pending, so the person can try again. Answering twice throws `AlreadyResumed`.
- `resolve` must be deterministic and must not return `suspend`; a `resolve` that throws rejects the answer with `InvalidData`.
- Pending interrupts survive a restart when the Controller has persistent [storage](../../integrations/storage.md). Keep the interruption's `id` and `version`, and the plugin's `id`, unchanged while interrupts are pending; resuming under another version fails with `ResumeIncompatible`.
- `stream.before`, `turn.decision`, `model.select` and `model.recover` can suspend the same way.

A tool can also pause itself with `context.suspend()`, a `payloadSchema` and a `responseSchema`; see [Tools](../../docs/agents/tools.md). Ask in a hook when the rule is about tools you did not write or applies to many tools; ask in the tool when the question is part of what the tool does.

### Make it your own

| You want to | Change |
| --- | --- |
| Ask only above an amount | Check `event.payload.arguments` before `suspend()`, as in [Build a plugin](build.md#5-ask-a-manager) |
| Let the person give a reason | Add `reason: z.string().optional()` to `responseSchema`, and put it in the text of `deny()` |
| Ask before the whole run starts | Suspend from `stream.before` instead of `tool.before` |

### Type plugin tools and interruptions

An Agent's types list its own tools; tools and interruptions that a plugin registers at run time are unknown to them. Declare them in core's `ToolMap` and `InterruptionMap`, and the capability kinds a plugin registers in `CapabilityMap`, in the plugin package beside their definitions, so every typed Agent of an application that imports the plugin lists them, and the application writes nothing:

```ts
declare module "@beavory/core" {
  interface InterruptionMap {
    "tool-approval:confirm": typeof approval; // the interruption's id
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
