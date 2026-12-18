---
title: Tools
description: What a tool is, a complete agent that checks stock with one, when to use a tool instead of your own code or a hook, how to return results and ask the user, and where to go next.
---

# Tools

A tool is a function the model can ask to call. Models can only write text; tools are how an agent reads your data and takes action. You describe the tool and its arguments, and Tessar shows that description to the model, checks the arguments it sends, runs your function and gives the result back to the model.

## Quickstart

This agent answers customers with a tool that checks a store's inventory:

```ts
// tools.ts
import { Agent } from "@tessar/core";
import { createTool } from "@tessar/core/tool";
import { OpenAIChat } from "@tessar/openai";
import { z } from "zod";

const inventory = new Map([
  ["TR-200", { name: "Trail running shoes", inStock: 4 }],
  ["RJ-10", { name: "Rain jacket", inStock: 0 }],
]);

const checkStock = createTool({
  name: "check_stock",
  description: "Check how many units of a product are in stock.",
  inputSchema: z.object({ sku: z.string().describe("Product code, for example TR-200") }),
  execute: ({ sku }) =>
    inventory.get(sku) ?? `No product has the code ${sku}. Ask the customer to check it.`,
});

const shop = new Agent({
  id: "shop-assistant",
  model: new OpenAIChat({ apiKey: process.env.OPENAI_API_KEY!, model: process.env.OPENAI_MODEL! }),
  instructions: "You help customers of an outdoor store. Use check_stock before you promise an item.",
  tools: { check_stock: checkStock },
});

const result = await shop.generate("Do you have the rain jacket RJ-10?");
for (const message of result.output) {
  if (message.role !== "assistant") continue;
  for (const part of message.content) if (part.type === "text") console.log(part.text);
}
// "Sorry, the rain jacket RJ-10 is out of stock right now."
```

Run it with `node --env-file=.env tools.ts` in a project set up as in [Installation](installation.md).

- `result.output` holds every message the execution produced: the tool call, the tool's result and the answer. The loop prints the assistant's text.
- The key in `tools` is the name the model sees, so `{ lookup: checkStock }` would expose the tool as `lookup`. Names must be unique across the Agent and its plugins.
- `inputSchema` is sent to the model as JSON Schema, with your `.describe()` text. Arguments that don't match it never reach `execute`: the model receives `Tool failed:` and the validation errors, so it can correct the call. A schema JSON Schema cannot represent, such as `z.date()`, throws `InvalidConfiguration` when you create the tool.
- `execute` receives the parsed arguments and a context. Pass `context.signal` to I/O so cancelling the execution also cancels your request. When the model asks for several tools at once, up to three run at the same time.

## When to use a tool

Use a tool when the model should decide whether and when to call your function.

| You need | Use |
| --- | --- |
| The model to look something up or act when the conversation calls for it | A tool |
| Something that must happen on every run, such as loading the user's profile | Your own code before you call the Agent, or a [plugin hook](../plugins/plugins-and-hooks.md) |
| Fixed steps in an order you decide | A [Graph](graph.md) whose steps call Agents |
| Approval or blocking for tools you did not write | A `tool.before` hook; see [Plugins and hooks](../plugins/plugins-and-hooks.md) |
| Dozens of tools without filling the model's context | [Code Mode](../plugins/code-mode.md) |

## Return a result

`execute` returns what the model reads next. Add `outputSchema` when you want that value typed and checked:

```ts
const getPrice = createTool({
  name: "get_price",
  description: "Get the current price of a product.",
  inputSchema: z.object({ sku: z.string() }),
  outputSchema: z.object({ sku: z.string(), price: z.number(), currency: z.string().default("USD") }),
  execute: async ({ sku }, { signal }) => {
    const response = await fetch(`https://shop.example.com/prices/${sku}`, { signal });
    if (!response.ok) throw new Error(`The price service answered ${response.status}`);
    return (await response.json()) as { sku: string; price: number };
  },
});
```

- Return a string and the model receives text; return any other JSON value and it receives data. Return a `ToolMessage` only when you need several content parts or metadata. Returning `undefined` is an error. You never set a tool call ID: Tessar links the result to its call.
- Return a string the model can act on when the problem is expected, as the quickstart does for an unknown code. Throw for an unexpected failure: the model receives `Tool failed: <message>` and the run continues, while the `tool.end` event and the tool execution record keep the full error. Keep secrets out of error messages, because the model sees them.
- With `outputSchema`, Tessar parses each result and sends the parsed value, so defaults such as `currency` apply. A result that doesn't match fails the call with `InvalidToolResult`; the message names fields and expected types, never the values.

Errors from a provider, a plugin or storage are different: they fail the whole execution, and `generate()` throws. The [createTool reference](../reference/create-tool.md#errors-and-retries) lists what the model sees for each failure.

## Ask the user before continuing

A tool can pause the execution and wait for an answer, for example to get approval. Return `context.suspend(payload)` from `execute`; when the answer arrives, `resume` runs instead of `execute`:

```ts
const cancelOrder = createTool({
  name: "cancel_order",
  description: "Cancel an order after the customer confirms.",
  inputSchema: z.object({ orderId: z.string() }),
  resumeSchema: z.boolean(),
  execute: ({ orderId }, context) => context.suspend({ question: `Cancel order ${orderId}?` }),
  resume: (confirmed, { orderId }) => (confirmed ? orders.cancel(orderId) : "The customer kept the order."), // orders is your data access
});
```

Add it to the Agent's `tools` as usual, here `{ check_stock: checkStock, cancel_order: cancelOrder }`. Your application then shows the question and sends the answer back:

```ts
const result = await shop.generate("Please cancel order 42.");

if (result.status === "suspended" && result.interrupt) {
  console.log(result.interrupt.payload); // { question: "Cancel order 42?" }
  const confirmed = true; // from your UI
  const continued = shop.resume({ threadId: result.threadId, interruptId: result.interrupt.id, value: confirmed });
  for await (const event of continued) {
    // The same execution continues; handle events as in Streaming.
  }
}
```

- `resumeSchema` checks the answer. An answer that fails it is rejected and the question stays pending; with `agent.resume()` the rejection arrives as a `stream.error` event with the code `InvalidResumeResponse`. Without `resume`, the checked answer is the tool result.
- A standalone Agent keeps the waiting execution in memory. To wait across a restart, use a [Controller](controller.md) with [storage](../integrations/storage.md), and answer with `session.resume({ interruptId, value })`; see [State and checkpoints](state-and-checkpoints.md).

## Expand your tools

| Goal | Start here |
| --- | --- |
| Retry timeouts and dropped connections | [Reference: errors and retries](../reference/create-tool.md#errors-and-retries) |
| Run a tool alone, such as one that writes files, or change how many run at once | [Reference: concurrency and side effects](../reference/create-tool.md#concurrency-and-side-effects) |
| Settle a call that was running when the process stopped | [Reference: recovery](../reference/create-tool.md#recovery) |
| Report progress while a tool runs, and show it | [Streaming](streaming.md) |
| Register tools, block them or ask for approval from a plugin | [Plugins and hooks](../plugins/plugins-and-hooks.md) |
| Give the Agent file and shell tools | [Workspace tools](../plugins/workspace-tools.md) |
| Test tools without a real model | [Reference: Testing](../reference/testing.md) |

Every option, the tool context and recovery are in the [createTool reference](../reference/create-tool.md).
