---
title: Request data
description: "Pass the user, plan or tenant of a request to tools and plugins, without showing it to the model."
---

# Request data

Tools and hooks often need to know who is asking. Pass that data with the call instead of writing it in the prompt: the model never sees it and cannot change it.

## Pass request data to plugins

Two more options carry your application's data into the execution:

- `context` is a JSON object that every plugin hook receives with the execution, for example the user's plan or a request ID for logging. The model never sees it. Every checkpoint of the execution stores it, so do not put secrets in it. After a [resume](suspend-and-resume.md#ask-from-a-tool) or a recover, hooks receive the same `context`, or the new one if you pass it to that call; see [State and checkpoints](../storage/checkpoints.md#what-a-checkpoint-holds-while-an-answer-runs).
- `scope` is a set of key-value pairs saved with the new Thread, such as `{ tenantId: "acme" }`. Later queries, `abort()` and `sendSignal()` calls can pass a `scope` and only reach Threads that match it.

```ts
const answer = await agent.generate("What does my plan include?", {
  context: { plan: "pro", requestId: "req-981" },
  scope: { tenantId: "acme" },
});
console.log(answer.status);
```

## Read request data in a tool

Give the tool a `contextSchema` to read the `context` passed to `generate()`. The tool receives only the part its schema keeps, as `context.context`:

```ts
defineTool({
  name: "list_orders",
  description: "List the tenant's orders",
  inputSchema: z.object({}),
  contextSchema: z.object({ tenantId: z.string() }),
  execute: (_input, { context }) => listOrders(context.tenantId),
});
```

If the context does not satisfy a tool's `contextSchema`, `generate()` rejects with `InvalidData` before any model call. This covers tools plugins register too. See the [defineTool reference](../../reference/define-tool.md).
