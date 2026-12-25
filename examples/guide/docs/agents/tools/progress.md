---
title: Tool progress
description: "Report how far a slow tool is, and show it while the Agent runs."
---

# Tool progress

An import or a build can take minutes. A tool can report its progress, so the person watching sees that something is happening.

## Report progress and stream tool events

A slow tool declares a `progressSchema` and reports progress with `context.progress(progress)`, which takes the schema's input type; a tool without `progressSchema` has no `progress` function, and calling it is a type error. Each call sends a `tool.progress` event with the parsed value, which must be JSON data. A value that does not match the schema throws `InvalidData` (`details.target` is `"progress"`) inside your tool and fails the call. Events reach hooks in call order and all before `tool.end`; a call made after the tool has finished is ignored.

```ts
const importCatalog = defineTool({
  name: "import_catalog",
  description: "Import products from the supplier feed.",
  inputSchema: z.object({ feedUrl: z.string() }),
  progressSchema: z.object({ imported: z.number(), total: z.number() }),
  execute: async ({ feedUrl }, { progress, signal }) => {
    const products = await supplier.read(feedUrl, { signal }); // supplier is your client
    for (const [index, product] of products.entries()) {
      signal.throwIfAborted();
      await catalog.save(product);
      progress({ imported: index + 1, total: products.length });
    }
    return { imported: products.length };
  },
});
```

When you stream the execution, each call produces these events:

```ts
import { tool } from "@beavory/core";

for await (const event of shop.stream("Import the new supplier feed.")) {
  if (event.type === tool.call.end && event.payload.status === "completed")
    console.log("model asked for", event.payload.toolName, event.payload.arguments);
  if (event.type === tool.start) console.log("running", event.payload.toolName);
  if (event.type === tool.progress) console.log("progress", event.payload.progress); // { imported: 1, total: 40 }, typed after checking event.payload.toolName
  if (event.type === tool.end) console.log("finished", event.payload.status, event.payload.error?.message);
}
```

- `tool.call.start` and `tool.call.end` come while the model is still writing its response. They describe the call it is asking for; nothing has run yet, and the arguments haven't been checked.
- `tool.start`, `tool.progress` and `tool.end` describe the run itself. Match them with `toolExecutionId`, which is also `context.toolExecutionId` inside your tool.
- When several tools run in one turn, the `tool.end` events come after all of them have finished, in the order the model asked for them. For live per-call status, use `tool.start` and `tool.progress`.
- Some calls get no `tool.end`: those still open when the execution stops or fails, and one whose result was saved right before a crash. The history has a result message for each.
- A failed or denied tool doesn't end the run: `tool.end` carries the `status` and `error`, and the model receives the failure as the result.

[Streaming](../streaming.md) covers the other events, and how to render tool progress from snapshots instead.
