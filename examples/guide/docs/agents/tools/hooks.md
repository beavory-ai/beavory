---
title: Tool hooks
description: "Watch, change or block tool calls from a plugin."
---

# Tool hooks

Some rules apply to many tools, or to tools you did not write: never cancel a business order, log every call. Put them in a hook instead of repeating them in each tool.

## Run logic around tool calls

Hooks let a [plugin](../../../plugins/plugins-and-hooks/index.md) watch, change or block every tool call, including calls to tools you did not write. Hooks need a [Controller](../../controller/index.md): an Agent without one runs no plugins.

```ts
import { Agent, Controller, tool, ToolDecision, type Plugin, type PluginContext } from "@beavory/core";

class OrderPolicyPlugin implements Plugin {
  readonly id = "order-policy";

  setup(beavory: PluginContext): void {
    beavory.hook(tool.before, (event) => {
      const { tool: called, arguments: args } = event.payload;
      if (called.name === "cancel_order" && String(args.orderId).startsWith("B2B-"))
        return ToolDecision.deny("Business orders are cancelled by the account team. Tell the customer.");
    });

    beavory.hook(tool.end, (event) => {
      const { toolExecutionId, status, error } = event.payload;
      console.log(`tool ${toolExecutionId}: ${status}${error ? ` (${error.message})` : ""}`);
    });
  }
}

const controller = new Controller({ id: "shop", agent: shop, plugins: [new OrderPolicyPlugin()] });
await controller.initialize();
```

After `controller.initialize()`, every execution of `shop`, through `shop.generate()` or a Session, runs these hooks. A denied call doesn't run: the model receives the reason as the tool result, the call has status `"denied"`, and the execution continues.

Beavory calls the tool hooks in this order for each call:

| Hook | Kind | Use it to |
| --- | --- | --- |
| `tool.prepare` | Transformation | Rewrite the arguments before they are validated, for example to fill in a tenant ID |
| `tool.before` | Decision | Allow, deny (skip this call), stop the whole execution, or suspend to ask a person |
| `tool.start`, `tool.progress` | Notification | Watch the call start and report progress |
| `tool.result` | Transformation | Replace the result message before it is saved and sent to the model |
| `tool.end` | Notification | Log or measure the finished call |

Things to know:

- `tool.before` runs only for calls that passed `inputSchema`. A call with invalid arguments or an unknown tool name fails before it, so the hook never sees it. `tool.end` runs for every call whose result the execution publishes, whatever its status, and for the calls still open when it is cancelled. Calls still open when the execution stops or fails, for example after `ToolDecision.stop()` or at `maxToolCalls`, get none, and neither does a call whose result was saved right before a crash.
- A denied call gets no `tool.start`, but it does get `tool.result` and `tool.end` with status `"denied"`. Watch denials in `tool.end`, or where you deny them; for an exact count, read the `status` of the stored `tool_executions` records.
- `tool.before` runs once per call, or again after a crash if it had not returned a decision. When a suspended tool resumes, its earlier decision is reused and the hook doesn't run again.
- `ToolDecision.stop(reason)` ends the execution with status `"stopped"` and your reason, without running the call.
- `tool.result` changes what is stored, not only what the model reads: the history, the `tool.end` event and later requests all get your replacement.

The full list of payloads is in [Events and hooks](../../../reference/events-and-hooks.md#tools-and-checkpoints), and what each hook kind may return is in [Hook kinds](../../../reference/plugin.md#hook-kinds).
