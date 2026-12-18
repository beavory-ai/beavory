---
title: Tools
description: Give an Agent typed functions to call. Validate arguments and results, decide which errors the model sees, retry, run tools alone, and pause a tool to ask the user.
---

# Tools

A tool is a function the model can ask to call. Models can only write text; tools are how an agent reads data and takes action. You give a tool a name, a description, a [Zod](https://zod.dev) schema for its arguments and an `execute` function. Tessar shows the schema to the model, checks the arguments it sends, runs your function and sends the result back.

## Quickstart

```ts
import { Agent } from "@tessar/core";
import { createTool } from "@tessar/core/tool";
import { OpenAIChat } from "@tessar/openai";
import { z } from "zod";

const getWeather = createTool({
  name: "get_weather",
  description: "Get the current temperature for a city.",
  inputSchema: z.object({
    city: z.string().describe("City name, for example Hanoi"),
  }),
  execute: async ({ city }, { signal }) => {
    const response = await fetch(
      `https://weather.example.com/now?city=${encodeURIComponent(city)}`,
      { signal },
    );
    return (await response.json()) as { celsius: number };
  },
});

const agent = new Agent({
  id: "weather",
  model: new OpenAIChat({
    apiKey: process.env.OPENAI_API_KEY!,
    model: process.env.OPENAI_MODEL!,
  }),
  tools: { get_weather: getWeather },
});

const result = await agent.generate("Is it warm in Hanoi right now?");
```

- The key in `tools` is the name the model sees, so `{ lookup: getWeather }` exposes the tool as `lookup`. Names must be unique across the Agent and its plugins.
- `execute` receives the parsed arguments and a context. Pass `context.signal` to I/O so cancelling the execution also cancels your request. `context.emit(progress)` reports progress as a `tool.update` event.
- When the model asks for several tools at once, up to three run at the same time.

## When to use a tool

Use a tool when the model should decide whether and when to call the function. If something must happen on every run, such as loading the user's profile, do it in your own code before calling the Agent, or in a plugin hook. If the steps are fixed and you decide their order, use a [Graph](graph.md). To require approval for tools you did not write, use a `tool.before` hook; see [Plugins and hooks](../plugins/plugins-and-hooks.md).

## Describe the arguments

`inputSchema` is converted to JSON Schema and sent to the model. Add `.describe()` to fields whose meaning is not obvious from their name; the model reads those descriptions.

Tessar checks the model's arguments against the schema before `execute` runs. If they do not match, `execute` does not run, and the model receives `Tool failed:` followed by the validation errors, so it can correct the call in its next turn.

The schema must be representable as JSON Schema. A type such as `z.date()` throws `InvalidConfiguration` when you create the tool, not when the model calls it.

## Return a result

`execute` can return:

- a string, which the model receives as text
- any other JSON value, such as `{ celsius: 31 }`, which the model receives as data
- a `ToolMessage`, when you need several content parts or metadata

Returning `undefined` is an error. You never set a tool call ID: Tessar links the result to the call that asked for it.

### Check results with an output schema

Add `outputSchema` to type what `execute` returns and to check it at runtime:

```ts
const add = createTool({
  name: "add",
  description: "Add two numbers.",
  inputSchema: z.object({ a: z.number(), b: z.number() }),
  outputSchema: z.object({ sum: z.number() }),
  execute: ({ a, b }) => ({ sum: a + b }),
});
```

Tessar parses each result with the schema and sends the parsed value, so defaults and transforms apply. If a result does not match, the call fails with `InvalidToolResult` and is not retried. The model sees a message such as `Tool failed: Tool add returned a result that does not match its outputSchema: sum: expected number`. The message names fields and expected types, never the values your tool returned.

An Agent wrapped as a tool should usually return plain text without an `outputSchema`. See the [createTool reference](../reference/create-tool.md#output-schema) for details.

## Handle errors

Decide whether a failure is something the model should work around, or something that should stop the run.

```ts
const getOrder = createTool({
  name: "get_order",
  description: "Look up an order by ID.",
  inputSchema: z.object({ orderId: z.string() }),
  execute: async ({ orderId }) => {
    const order = await orders.find(orderId); // orders is your data access
    if (!order) return `No order ${orderId} exists. Ask the user to check the ID.`;
    return order;
  },
});
```

- **Return a string** when the model can act on the problem, as above. The run continues normally.
- **Throw** for an unexpected failure. The model receives `Tool failed: <message>`, the run continues, and the `tool.end` event and the tool execution record keep the full error. Keep secrets out of error messages, because the model sees them.
- **Failures that stop the run:** a `TessarError` whose `source` is `provider`, `plugin` or `storage`, and storage or ownership errors, fail the whole execution instead of going to the model. `generate()` then throws.

A tool call that a `tool.before` hook denies does not run; the model receives the hook's reason, or `Tool denied`.

## Retry connection failures

```ts
const fetchPrice = createTool({
  name: "fetch_price",
  description: "Fetch the latest price for a product.",
  inputSchema: z.object({ sku: z.string() }),
  retry: { maxRetries: 2, delayMs: 300 },
  execute: ({ sku }, { signal }) => prices.get(sku, { signal }), // prices is your client
});
```

`maxRetries` counts extra attempts, so `2` allows three runs. Only connection and timeout errors are retried, such as `ECONNRESET` or a `TimeoutError`. Other errors, including HTTP error responses, are handled as described in [Handle errors](#handle-errors).

## Run a tool on its own

Set `exclusive: true` on a tool that must not overlap other calls, such as one that writes files or runs commands. Calls before it finish first, it runs alone, and later calls wait until it is done.

```ts
const writeNote = createTool({
  name: "write_note",
  description: "Save a note to disk.",
  inputSchema: z.object({ path: z.string(), content: z.string() }),
  exclusive: true,
  execute: async ({ path, content }) => {
    await writeFile(path, content); // from node:fs/promises
    return { written: path };
  },
});
```

To change how many calls run at once for the whole Agent, set `tools: { concurrency: 1, ... }`; the default is 3.

Tessar saves progress between steps, but that does not make an outside side effect happen exactly once. If the process stops while a tool is writing to another system, the outcome is unknown. Make such tools idempotent, and add `recovery` so Tessar can check what happened; see [Recovery](../reference/create-tool.md#recovery).

## Ask the user before continuing

A tool can pause the execution and wait for an answer, for example to get approval. Return `context.suspend(payload)` from `execute`. When the answer arrives, `resume` runs instead of `execute`:

```ts
const publishReport = createTool({
  name: "publish_report",
  description: "Publish a report after the user approves.",
  inputSchema: z.object({ reportId: z.string() }),
  resumeSchema: z.boolean(),
  execute: ({ reportId }, context) =>
    context.suspend({ question: `Publish report ${reportId}?` }),
  resume: (approved, { reportId }) =>
    approved ? publish(reportId) : "The user declined.", // publish is your function
});
```

`resumeSchema` checks the answer. `resume(answer, input, context)` turns it into the tool result, or suspends again to ask another question. Without `resume`, the checked answer is the result.

Your application shows the question and sends the answer back:

```ts
const result = await agent.generate("Publish report r-1.");

if (result.status === "suspended" && result.interrupt) {
  console.log(result.interrupt.payload); // { question: "Publish report r-1?" }
  const approved = true; // from your UI

  const continued = agent.resume({
    threadId: result.threadId,
    interruptId: result.interrupt.id,
    value: approved,
  });
  for await (const event of continued) {
    // The same execution continues; handle events as in Streaming.
  }
}
```

- An answer that fails `resumeSchema` is rejected, and the question stays pending so the user can try again. With `agent.resume()`, the rejection arrives as a `stream.error` event with the code `InvalidResumeResponse`.
- A standalone Agent keeps the waiting execution in memory. To wait across a process restart, use a [Controller](controller.md) with a [storage backend](../integrations/storage.md).
- With a Session, call `session.resume({ interruptId, value })`; events continue on your existing subscription. See [Sessions and threads](sessions-and-threads.md).

## Next

| Goal | Start here |
| --- | --- |
| React to tool events as they happen | [Streaming](streaming.md) |
| Register tools or gate them from a plugin | [Plugins and hooks](../plugins/plugins-and-hooks.md) |
| Understand how a paused run is saved | [State and checkpoints](state-and-checkpoints.md) |
| Give an agent file and shell tools | [Workspace tools](../plugins/workspace-tools.md) |
| See every tool option, the context and recovery | [Reference: createTool](../reference/create-tool.md) |
