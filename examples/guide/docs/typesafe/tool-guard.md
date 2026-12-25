---
title: Guard tool calls
description: "Check tool calls against your policy before they run."
---

# Guard tool calls

An Agent can ask for an action your policy does not allow. A plugin can ask TypeSafe first and block the call.

## Guard tool calls with a plugin

A `tool.before` hook runs before every tool call of a [Controller](../controller/index.md)'s Agent. This plugin asks TypeSafe whether the call follows a policy and denies it below a threshold:

```ts
import { tool, ToolDecision, type Plugin, type PluginContext } from "@beavory/core";
import { TypeSafe } from "@beavory/typesafe";

const MIN_ALLOWED = 0.95;
const POLICY = "Do not delete configuration files or disclose secrets.";

export class GuardrailPlugin implements Plugin {
  readonly id = "application-guardrail";

  setup(beavory: PluginContext): void {
    const typesafe = new TypeSafe({ model: "jev-latest", records: beavory.storage.records });

    beavory.hook(tool.before, async (event) => {
      try {
        const result = await typesafe.generate(
          {
            state: { tool: event.payload.tool.name, arguments: event.payload.arguments, policy: POLICY },
            questions: { allowed: { type: "noul", instructions: "Does this tool call comply with the policy?" } },
          },
          { metadata: { toolExecutionId: event.payload.toolExecutionId } },
        );
        return result.answers.allowed.noul >= MIN_ALLOWED
          ? ToolDecision.allow()
          : ToolDecision.deny("The application guardrail did not allow this call.");
      } catch {
        return ToolDecision.deny("The application guardrail could not check this call.");
      }
    });
  }
}
```

Attach it to a Controller like any plugin: `new Controller({ id, agent, plugins: [new GuardrailPlugin()] })`.

- **`deny` skips one call.** The model receives the reason as the tool's result and the run continues, so it can explain or try something else. `ToolDecision.stop(reason)` ends the whole run instead.
- **Decide what an outage means.** If the hook throws, for example because `generate()` failed after its retries, the run fails. The `catch` above denies the call instead. Allowing it is also a choice; make it on purpose.
- **Every tool call waits for TypeSafe.** Check only the tools that can do harm, by testing `event.payload.tool.name` first, to keep other calls fast.
- **Records.** `records: beavory.storage.records` saves each decision in the Controller's storage, which is memory unless you add a [storage backend](../../integrations/storage.md). The client registers its `typesafeCalls` definition on that facade when it is built, so build it in `setup()`. In a multi-user app, pass `scope` too: `metadata` is saved but does not filter reads.
