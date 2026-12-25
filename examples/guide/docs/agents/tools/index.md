---
title: Tools overview
description: "Give an Agent functions to call: a first tool, several tools, and tools shared by Agents."
---

# Tools overview

A tool is a function the model can ask to call. Models can only write text; tools are how an agent reads your data and takes action. You describe the tool and its arguments, and Beavory shows that description to the model, checks the arguments it sends, runs your function and gives the result back to the model.

You create a tool with `defineTool()` from `@beavory/core/tool` and give it to an [Agent](../index.md) in its `tools` option. The same tool object works in any Agent, in a [plugin](../../../plugins/plugins-and-hooks/index.md), and in [Code Mode](../../../plugins/code-mode/index.md).

## Quickstart

This agent answers customers with a tool that checks a store's inventory:

```ts
// tools.ts
import { Agent } from "@beavory/core";
import { defineTool } from "@beavory/core/tool";
import { OpenAIChat } from "@beavory/openai";
import { z } from "zod";

const inventory = new Map([
  ["TR-200", { name: "Trail running shoes", inStock: 4 }],
  ["RJ-10", { name: "Rain jacket", inStock: 0 }],
]);

const checkStock = defineTool({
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
if (result.status !== "completed") throw new Error(result.error?.message ?? result.status);
for (const message of result.messages) {
  if (message.role !== "assistant") continue;
  for (const part of message.content) if (part.type === "text") console.log(part.text);
}
// "Sorry, the rain jacket RJ-10 is out of stock right now."
```

Run it with `node --env-file=.env tools.ts` in a project set up as in [Installation](../../installation.md).

Here is what happens when it runs:

1. Beavory sends the model your instructions, the question and a description of `check_stock`: its name, its `description` and its `inputSchema` converted to JSON Schema.
2. The model answers with a tool call instead of text: `check_stock` with the arguments `{ "sku": "RJ-10" }`.
3. Beavory parses the arguments with `inputSchema` and calls `execute` with the parsed value. `execute` returns `{ name: "Rain jacket", inStock: 0 }`.
4. Beavory adds the call and its result to the conversation and asks the model again. This time the model writes text, so the execution ends with status `"completed"`.

`result.messages` holds every message the execution produced, in order:

```ts
// [
//   { role: "assistant", content: [{ type: "tool-call", toolName: "check_stock", arguments: { sku: "RJ-10" }, ... }] },
//   { role: "tool", content: [{ type: "data", data: { name: "Rain jacket", inStock: 0 } }], toolCallId: ... },
//   { role: "assistant", content: [{ type: "text", text: "Sorry, the rain jacket RJ-10 is out of stock right now." }] },
// ]
```

The loop in the quickstart skips the first two messages and prints only the assistant's text.

## When to use a tool

Use a tool when the model should decide whether and when to call your function. A tool costs a model round trip: the model asks, Beavory runs your code, and the model reads the result before it continues.

| You need | Use |
| --- | --- |
| The model to look something up or act when the conversation calls for it | A tool |
| Something that must happen on every run, such as loading the user's profile | Your own code before you call the Agent, or a [plugin hook](../../../plugins/plugins-and-hooks/index.md) |
| Fixed steps in an order you decide | A [Graph](../../graph/index.md) whose steps call Agents |
| Approval or blocking for tools you did not write | A `tool.before` hook; see [Run logic around tool calls](hooks.md#run-logic-around-tool-calls) |
| Dozens of tools without filling the model's context | [Code Mode](../../../plugins/code-mode/index.md) |

## Give an Agent several tools

Put every tool in the Agent's `tools` object. The key is the name the model sees, so you can expose a tool under a different name without changing its definition:

```ts
const shop = new Agent({
  id: "shop-assistant",
  model,
  tools: {
    check_stock: checkStock,
    search: searchProducts, // the model sees this tool as "search"
    get_price: getPrice,
  },
});
```

The `name` you gave `defineTool()` is used only when the key is the same. Under another key Beavory makes a copy of the tool with the key as its name, and that name appears in error messages such as `Tool search returned a result...`. Names must be unique across the Agent and the [plugins](../../../plugins/plugins-and-hooks/index.md) of its Controller.

Every tool's name, description and JSON Schema goes into every model request. A handful of tools costs little. With dozens, the definitions take a large part of the context and the model picks the wrong tool more often; that is when to move to [Code Mode](#when-to-move-to-code-mode).

### Share tools across Agents

A tool is an immutable value with no state of its own, so you can define it once in a module and give it to several Agents:

```ts
// tools/catalog.ts
export const catalogTools = { check_stock: checkStock, get_price: getPrice };

// agents.ts
const sales = new Agent({ id: "sales", model, tools: { ...catalogTools, create_quote: createQuote } });
const support = new Agent({ id: "support", model, tools: { ...catalogTools, get_order: getOrder } });
```

When a tool needs per-Agent settings, such as an API client with different credentials, write a function that takes the settings and returns `defineTool({ ... })`. To add the same tools to every Agent of an application without listing them, register them from a plugin with `beavory.tools.register(tool)`; see [Plugins and hooks](../../../plugins/plugins-and-hooks/index.md).

## When to move to Code Mode

Plain tools are the right default. Each call is one round trip: the model calls a tool, reads the whole result, then decides on the next call. [Code Mode](../../../plugins/code-mode/index.md) gives the model one tool that runs a short script calling your tools instead.

| Situation | Plain tools | Code Mode |
| --- | --- | --- |
| Up to a few dozen tools | Every definition is in every request; fine | Not needed |
| Many tools, most unused in a given request | Definitions fill the context | The model searches for the tools it needs |
| A task that chains several dependent calls | One model round trip per call | One script, one round trip |
| Large intermediate results | Each one is sent to the model | The script filters them; only its return value reaches the model |
| Approval for individual calls | `context.suspend()` or a `tool.before` hook | Supported; see the Code Mode page |

Your tools stay ordinary `defineTool()` tools either way, so you can move later without rewriting them.

## In this section

| Page | What it covers |
| --- | --- |
| [Input and results](input-and-results.md) | Describe a tool's arguments, return a result and check it with a schema. |
| [Tool errors](errors.md) | Decide what the model sees when a tool fails, and retry dropped connections. |
| [Recover a tool call](recovery.md) | Make sure a payment or an email happens once, even when the process stops in the middle. |
| [Run tools in parallel](concurrency.md) | Run several tool calls at the same time, or make one run alone. |
| [Agents as tools](agents-as-tools.md) | Let one Agent hand a task to another Agent. |
| [Cancel a tool](cancellation.md) | Stop a tool's own work when its run is cancelled. |
| [Tool hooks](hooks.md) | Watch, change or block tool calls from a plugin. |
| [Tool progress](progress.md) | Report how far a slow tool is, and show it while the Agent runs. |

## Expand your tools

| Goal | Start here |
| --- | --- |
| Settle a call that was running when the process stopped | [Reference: recovery](../../../reference/define-tool.md#recovery) |
| Make a pending approval survive a restart | [Sessions: suspend and resume](../../sessions/suspend-and-resume.md) |
| Register tools, block them or ask for approval from a plugin | [Plugins and hooks](../../../plugins/plugins-and-hooks/index.md) |
| Give the Agent file and shell tools | [Workspace tools](../../../plugins/workspace-tools/index.md) |
| Show tool progress in a UI | [Streaming](../streaming.md) |
| Test tools without a real model | [Reference: Testing](../../../reference/testing.md) |

Every option, the tool context and recovery are in the [defineTool reference](../../../reference/define-tool.md).
