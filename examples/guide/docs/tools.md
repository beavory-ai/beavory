---
title: Tools
description: Tools are typed functions the model can call. Learn results, concurrency, exclusive tools, retries, suspension and resume.
---

# Tools

A tool is a typed function the model can call. You provide a name, description, Zod schema and an implementation. Tessar shows the schema to the model, validates the arguments it sends and ties each result to the call that asked for it.

## Why it exists

Models can only produce text. Tools are how an agent reads data and takes action. Defining them with a schema keeps arguments validated before your code runs, and the same definition works whether you register it on an Agent or from a plugin.

## Define a tool

```ts
import { Agent } from "@tessar/core";
import { createTool } from "@tessar/core/tool";
import { z } from "zod";

const add = createTool({
  name: "add",
  description: "Add two numbers and return their sum.",
  inputSchema: z.object({ a: z.number(), b: z.number() }),
  execute: ({ a, b }, context) => {
    context.signal.throwIfAborted();
    context.emit({ stage: "calculating" });
    return { sum: a + b };
  },
});

const agent = new Agent({ id: "calculator", model, tools: { add } });
```

Object keys are the registered names: `tools: { explain_addition: explain }` exposes the tool as `explain_addition`. Tool names must be unique across the Agent and plugins.

`execute(input, context)` receives the parsed input and the current `signal`, `threadId`, `streamId`, `turnId` and `toolExecutionId`. Use `emit()` for progress events.

| Return value | Result |
| --- | --- |
| String | A `ToolMessage` with text |
| JSON value | A `ToolMessage` with a `data` part |
| `new ToolMessage(...)` | Explicit content parts and metadata |

Returning `undefined` is an error. You never supply a tool call ID.

### Validate results with an output schema

Add `outputSchema` to type `execute` and `resume` and to check their results at runtime:

```ts
const add = createTool({
  name: "add",
  description: "Add two numbers and return their sum.",
  inputSchema: z.object({ a: z.number(), b: z.number() }),
  outputSchema: z.object({ sum: z.number() }),
  execute: ({ a, b }) => ({ sum: a + b }),
});
```

Tessar parses every result except a suspension and returns the parsed value. A `ToolMessage` or a mismatching value fails with `InvalidToolResult`: the model sees `Tool failed: Tool add returned a result that does not match its outputSchema: sum: expected number`, the tool execution record keeps the full error, and the call is not retried. The message names fields and expected types, never the received values; keys taken from the data (`z.record`, `z.map`, `catchall`) show as `*`.

An Agent wrapped as a tool should normally return text without `outputSchema`. If it declares one, parse and retry inside `execute`; core validation is the final guard. See [createTool](../reference/create-tool.md#output-schema).

## Concurrency and exclusive tools

When the model requests several calls at once, up to three run concurrently. Change the limit with `tools: { concurrency: 4, add }`.

Set `exclusive: true` on a tool that must not overlap other calls, such as one that writes files or runs commands. Calls before it finish first, it runs alone, and later calls start after it completes.

```ts
const writeFile = createTool({
  name: "write_file",
  description: "Write a file.",
  inputSchema: z.object({ path: z.string(), content: z.string() }),
  exclusive: true,
  execute: async ({ path, content }) => {
    await writeFileToDisk(path, content); // your function
    return { written: path };
  },
});
```

A saved checkpoint does not make an external side effect run exactly once. Design idempotency and recovery for tools that change the outside world.

## Retry connection failures

```ts
const getOrder = createTool({
  name: "get_order",
  description: "Look up an order.",
  inputSchema: z.object({ orderId: z.string() }),
  retry: { maxRetries: 2, delayMs: 300 },
  execute: ({ orderId }, { signal }) => orders.get(orderId, { signal }),
});
```

`maxRetries` counts additional attempts, so `2` allows three executions. Only recognized connection and timeout errors are retried. Invalid arguments and HTTP responses go through normal error handling.

## Suspend a tool to ask for input

A tool can return `context.suspend(payload)` instead of a result. Tessar persists the waiting request and emits `stream.suspended`. The execution stays available until someone answers. `execute()` does not run again when the answer arrives.

`resumeSchema` validates the answer. The optional `resume(response, input, context)` callback turns it into the tool result, or suspends again to re-ask. Without `resume`, the validated response becomes the result.

```ts
const approve = createTool({
  name: "publish_report",
  description: "Publish a report after the user approves.",
  inputSchema: z.object({ reportId: z.string() }),
  resumeSchema: z.boolean(),
  execute: ({ reportId }, context) =>
    context.suspend({ question: "Publish this report?", reportId }),
  resume: (approved, { reportId }) =>
    approved ? publish(reportId) : "User declined publication.", // publish is your function
});
```

## Resume an execution

Your application owns the UI. Read the pending request from the `stream.suspended` event, then send the answer back.

```ts
import { stream } from "@tessar/core";

let interruptId = "";
let threadId = "";
const run = agent.stream("Publish report r-1.");
for await (const event of run) {
  if (event.type === stream.suspended) {
    interruptId = event.payload.interrupt.id;
    threadId = run.threadId;
  }
}

// Later, in your form handler:
for await (const event of agent.resume({ threadId, interruptId, value: true })) {
  // The same execution continues.
}
```

With a Session, subscribe once and call `session.resume({ interruptId, value })`; events continue on the same subscription. An invalid answer leaves the request pending so the user can correct it. A standalone Agent keeps pending state in memory. Surviving a process restart requires a storage backend.

To enforce approval across existing tools without editing them, use a `tool.before` hook instead; see [plugins and hooks](../plugins/plugins-and-hooks.md).

## Next

- [Plugins and hooks](../plugins/plugins-and-hooks.md) can register tools and gate their execution.
- [State and checkpoints](state-and-checkpoints.md) explain how pending requests survive.
- The Guides section covers tool errors and typed inference.
