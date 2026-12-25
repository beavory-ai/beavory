---
title: Tool calls
description: "Rewrite, block or replace a tool call."
---

# Tool calls

Every tool call passes through hooks, also for tools you did not write. This is the place for rules.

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
| `execution.suspend(definition, payload?)` | The execution pauses until a person answers. Pass a payload only when the definition has a `payloadSchema`. See [Suspend and resume](suspend-and-resume.md). |

Write the `deny` reason for the model, not for a log: it reads it and decides what to say next. Say what happened and what it may do instead, as the [quickstart](index.md#quickstart) does. After a `stop`, `agent.generate()` resolves with `status: "stopped"` and the reason in `result.reason`; `stream.end` carries the same outcome when you stream.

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
