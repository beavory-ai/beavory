---
title: Tools
description: "Give an Agent functions to call: schemas, results, errors, parallel calls, progress, hooks and recovery."
---

# Tools

A tool is a function the model can ask to call. Models can only write text; tools are how an agent reads your data and takes action. You describe the tool and its arguments, and Beavory shows that description to the model, checks the arguments it sends, runs your function and gives the result back to the model.

You create a tool with `createTool()` from `@beavory/core/tool` and give it to an [Agent](index.md) in its `tools` option. The same tool object works in any Agent, in a [plugin](../../plugins/plugins-and-hooks/index.md), and in [Code Mode](../../plugins/code-mode/index.md).

## Quickstart

This agent answers customers with a tool that checks a store's inventory:

```ts
// tools.ts
import { Agent } from "@beavory/core";
import { createTool } from "@beavory/core/tool";
import { OpenAIChat } from "@beavory/openai";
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
if (result.status !== "completed") throw new Error(result.error?.message ?? result.status);
console.log(result.text);
// "Sorry, the rain jacket RJ-10 is out of stock right now."
```

Run it with `node --env-file=.env tools.ts` in a project set up as in [Installation](../installation.md).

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

`result.text` is the text of the last one. To see which tools ran, read `result.tools`:

```ts
for (const tool of result.tools) console.log(tool.toolName, tool.arguments, tool.status, tool.output);
// check_stock { sku: "RJ-10" } succeeded { name: "Rain jacket", inStock: 0 }
```

[Read the output](index.md#read-the-output) lists the fields.

## When to use a tool

Use a tool when the model should decide whether and when to call your function. A tool costs a model round trip: the model asks, Beavory runs your code, and the model reads the result before it continues.

| You need | Use |
| --- | --- |
| The model to look something up or act when the conversation calls for it | A tool |
| Something that must happen on every run, such as loading the user's profile | Your own code before you call the Agent, or a [plugin hook](../../plugins/plugins-and-hooks/index.md) |
| Fixed steps in an order you decide | A [Graph](../graph/index.md) whose steps call Agents |
| Approval or blocking for tools you did not write | A `tool.before` hook; see [Run logic around tool calls](#run-logic-around-tool-calls) |
| Dozens of tools without filling the model's context | [Code Mode](../../plugins/code-mode/index.md) |

## Define the input schema

The model knows only what you tell it: the tool's name, its `description` and its `inputSchema`. Use `.describe()` on any field whose meaning or format isn't obvious from its name, and use enums and limits to narrow what the model may send.

```ts
const searchProducts = createTool({
  name: "search_products",
  description: "Search the catalog. Returns at most `limit` products, best match first.",
  inputSchema: z.object({
    query: z.string().describe("Words the customer used, for example 'waterproof jacket'"),
    category: z.enum(["shoes", "jackets", "tents"]),
    limit: z.number().int().min(1).max(20).default(5),
  }),
  execute: ({ query, category, limit }) => catalog.search(query, { category, limit }), // catalog is your data access
});
```

Beavory converts `inputSchema` to JSON Schema once, when you create the tool, and sends that JSON Schema with every model request. The model sees this for `search_products`:

```ts
// {
//   $schema: "https://json-schema.org/draft/2020-12/schema",
//   type: "object",
//   properties: {
//     query: { type: "string", description: "Words the customer used, for example 'waterproof jacket'" },
//     category: { type: "string", enum: ["shoes", "jackets", "tents"] },
//     limit: { default: 5, type: "integer", minimum: 1, maximum: 20 },
//   },
//   required: ["query", "category"],
// }
```

`execute` receives the value Zod parsed, not the raw arguments, so defaults are already filled in: if the model leaves out `limit`, `execute` gets `limit: 5`. The TypeScript type of the first argument comes from the schema.

### When the arguments are wrong

Models sometimes send arguments that don't match the schema: a string where you asked for a number, or a missing field. Beavory checks every call before `execute` runs. When the check fails, `execute` doesn't run, and the model receives `Tool failed:` followed by Zod's list of problems:

```text
Tool failed: [
  {
    "expected": "number",
    "code": "invalid_type",
    "path": [
      "limit"
    ],
    "message": "Invalid input: expected number, received string"
  }
]
```

The execution continues, and the model usually corrects the call in its next turn. This counts as a failed call: the `tool.end` event has status `"failed"` and an error with the code `ZodError`, and no `tool.start` event is sent because your function never started.

### Schemas JSON Schema can't express

The schema must be representable as JSON Schema, because that is what the provider receives. A type such as `z.date()`, `z.bigint()` or a custom refinement-only type throws `InvalidConfiguration` from `createTool()`, when your module loads, not later when the model calls the tool:

```text
InvalidConfiguration: Schema cannot be represented as JSON Schema: Date cannot be represented in JSON Schema
```

Accept a date as a string and convert it inside `execute`, for example `z.string().describe("ISO date, for example 2026-03-01")`.

## Return a result

Whatever `execute` returns becomes the tool result: a message with the role `"tool"` that Beavory links to the call and sends to the model in the next request.

| `execute` returns | The tool result holds | The model receives |
| --- | --- | --- |
| A string | One text part | The text |
| Any other JSON value: object, array, number, boolean, `null` | One `data` part | The value as JSON text |
| A `ToolMessage` | Your content parts and metadata, as they are | Depends on the provider; the OpenAI adapter accepts only text and data parts |
| `undefined` | An error | `Tool failed: Tool execute must return a result` |
| `context.suspend(payload)` (or `context.suspend()` without `payloadSchema`) | Nothing yet; the execution pauses | See [Ask the user before continuing](suspend-and-resume.md#ask-from-a-tool) |

You never set a tool call ID: Beavory binds the result to the call that asked for it. The value must be plain JSON data. A `Date`, a class instance or a function inside it fails the call.

Every tool result stays in the conversation and is sent again with each later model request in the same execution, and in later executions when you continue the conversation. Return what the model needs to decide its next step, not everything your API gave you: a large result costs tokens on every following turn. If your application needs the full data, keep it yourself, keyed by `context.toolExecutionId`, and return a summary.

### Check results with an output schema

Add `outputSchema` when you want the result typed and checked at runtime. This is useful when the data comes from a service you don't control:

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

TypeScript now requires `execute` to return the schema's input type, so `currency` may be left out. At runtime Beavory parses the result with the schema and sends the parsed value, so defaults and transforms apply: the model receives `{ sku, price, currency: "USD" }`.

When a result doesn't match, the call fails with `InvalidData` (`details.target` is `"toolOutput"`) and isn't retried. The model sees a message that names the fields and the expected types, never the values your tool returned, so a mismatch can't leak data into the conversation:

```text
Tool failed: toolOutput does not match its schema: price: expected number
```

Keys that come from the data, such as the keys of a `z.record()`, show as `*`. The full error is on the `tool.end` event and on the tool execution record. When the call succeeds, the parsed value is the `output` of the `tool.end` event, the tool execution record and the Session's `state.tools`; it is `null` for a `ToolMessage` result.

`outputSchema` changes how you report expected problems. Returning a string such as `"No product has that code."` from a tool with an object `outputSchema` fails with `result: expected object`, and the model gets that validation message instead of yours. To report an expected failure, throw from `execute` (see the next section), or make it part of the schema:

```ts
const priceResult = z.union([
  z.object({ sku: z.string(), price: z.number() }),
  z.object({ error: z.string() }), // for example { error: "No product has that code." }
]);
// createTool({ ..., outputSchema: priceResult, ... })
```

The parsed output must also be JSON: a schema whose output is a `Date` or a `bigint` fails with `InvalidData`. The model never sees `outputSchema` itself; it is for your code. The server lists it in `GET /api/agents/:agentId/tools`, and `tool.outputJsonSchema` holds its JSON Schema.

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

The `name` you gave `createTool()` is used only when the key is the same. Under another key Beavory makes a copy of the tool with the key as its name, and that name appears in error messages such as `Tool search returned a result...`. Names must be unique across the Agent and the [plugins](../../plugins/plugins-and-hooks/index.md) of its Controller.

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

When a tool needs per-Agent settings, such as an API client with different credentials, write a function that takes the settings and returns `createTool({ ... })`. To add the same tools to every Agent of an application without listing them, register them from a plugin with `beavory.tools.register(tool)`; see [Plugins and hooks](../../plugins/plugins-and-hooks/index.md).

## Agents as tools

A specialist with its own instructions and tools often does better than one Agent that does everything. The main Agent calls it like any other tool. There is no special API: run the other Agent inside `execute` and return its answer.

```ts
const summarizer = new Agent({
  id: "summarizer",
  model,
  instructions: "Summarize product reviews in two sentences. Mention recurring complaints.",
});

const summarizeReviews = createTool({
  name: "summarize_reviews",
  description: "Summarize the customer reviews of a product.",
  inputSchema: z.object({ sku: z.string() }),
  execute: async ({ sku }, { signal }) => {
    const reviews = await reviewStore.list(sku); // reviewStore is your data access
    const result = await summarizer.generate(reviews.join("\n\n"), { signal });
    if (result.status !== "completed") throw new Error(`The summary ${result.status}.`);
    return result.text;
  },
});
```

Pass `signal`, so cancelling the main Agent also cancels the specialist.

> [!NOTE]
> The two runs are separate. The specialist sees only the text you pass, not the conversation, and its tokens are not in the main result's `usage`. Read the specialist's own `result.usage` to count them.

### Return data and show progress

Ask the specialist for [structured output](structured-output.md) to get checked data instead of text. Stream it to report what it is doing:

```ts
import { Agent, stream, tool } from "@beavory/core";

const findings = z.object({ summary: z.string(), complaints: z.array(z.string()) });

const analyst = new Agent({
  id: "review-analyst",
  model,
  instructions: "Read the reviews of a product and list what customers complain about.",
  tools: { read_reviews: readReviews },
});

const analyzeReviews = createTool({
  name: "analyze_reviews",
  description: "Find out what customers say about a product.",
  inputSchema: z.object({ sku: z.string() }),
  outputSchema: findings,
  progressSchema: z.object({ step: z.string() }),
  execute: async ({ sku }, { signal, progress }) => {
    for await (const event of analyst.stream(`Analyze the reviews of ${sku}.`, { outputSchema: findings, signal })) {
      if (event.type === tool.start) progress({ step: event.payload.toolName });
      if (event.type === stream.end && event.payload.status === "completed" && event.payload.output) return event.payload.output;
    }
    throw new Error("The review analysis did not finish.");
  },
});
```

The main stream gets a `tool.progress` event for each step, such as `{ step: "read_reviews" }`, and `tool.end` carries the checked data in `output`.

### When the specialist asks a question

A specialist's own tool can [ask a person](suspend-and-resume.md). Its run then ends as `"suspended"`, and your tool must pass the question on: suspend with the same question, and give the answer to the specialist in `resume`. Here `writer` has a `send_email` tool that asks before it sends:

```ts
type Question = NonNullable<Awaited<ReturnType<typeof writer.generate>>["interrupt"]>;
const waiting = new Map<string, Question>();

const writeEmail = createTool({
  name: "write_email",
  description: "Write an email to a customer and send it after approval.",
  inputSchema: z.object({ task: z.string() }),
  payloadSchema: z.object({ question: z.string() }),
  responseSchema: z.boolean(),
  execute: async ({ task }, context) => {
    const result = await writer.generate(task, { signal: context.signal });
    if (result.interrupt?.definitionId === "send_email") {
      waiting.set(context.toolExecutionId, result.interrupt);
      return context.suspend({ question: result.interrupt.payload?.question ?? "Send the email?" });
    }
    return result.status;
  },
  resume: async (approved, _input, context) => {
    const interrupt = waiting.get(context.toolExecutionId);
    waiting.delete(context.toolExecutionId);
    if (interrupt?.definitionId !== "send_email") throw new Error("The question is no longer open.");
    const result = await writer.generate({ resume: { interrupt, value: approved } }, { signal: context.signal });
    return result.status;
  },
});
```

This keeps the specialist's question in memory, so it is lost when the process stops. If a question must survive a restart, put the tool that asks on the main Agent, and let the specialist only prepare the text.

### When the process stops

The specialist's run is not part of the main Agent's checkpoints. If the process stops while it works, recovery treats it like any tool that was running: the main answer ends as `cancelled` with reason `ToolOutcomeUnknown`. A specialist that only reads and writes text can safely start over, so say so with `recovery`:

```ts
recovery: {
  idempotencyKey: (_input, { id }) => id,
  reconcile: () => ({ status: "safeToRetry" }),
},
```

The specialist then runs again from the start, and you pay for its model calls again. See [Recover a tool call](#recover-a-tool-call).

## Handle errors

Decide for each failure whether the model should work around it or whether the run should stop.

```ts
const getOrder = createTool({
  name: "get_order",
  description: "Look up an order by its number.",
  inputSchema: z.object({ orderId: z.string() }),
  execute: async ({ orderId }, { signal }) => {
    const order = await orders.find(orderId, { signal }); // orders is your data access
    if (!order) return `No order ${orderId} exists. Ask the customer to check the number.`;
    return order;
  },
});
```

- **Return a string** when the problem is expected and the model can act on it, as above for an unknown order number. To the model this is an ordinary result, and the call counts as succeeded.
- **Throw** for an unexpected failure. The model receives `Tool failed: <message>` and the execution continues, so the model can try another approach or tell the user. The call has status `"failed"`, and the `tool.end` event and the tool execution record keep the full error, with `source: "tool"` and the tool name.

The model reads the thrown message word for word. Keep secrets, connection strings and internal hostnames out of it; throw a new error with a short message and log the original yourself.

Every failure below goes back to the model, and the execution continues:

| Failure | The model receives |
| --- | --- |
| The arguments don't match `inputSchema` | `Tool failed:` and the Zod issues |
| The model calls a tool name that isn't registered | `Tool failed: No registered tool executor` |
| `execute` or `resume` throws | `Tool failed: <message>` |
| An effect run by `execute` with `context.effects.execute()` throws | `Tool failed: <message>` |
| The result doesn't match `outputSchema` | `Tool failed: <InvalidData message>` |
| The result is `undefined` or holds U+0000 | `Tool failed: <InvalidToolResult message>` |
| A `tool.before` hook denies the call | The hook's reason, or `Tool denied` |

A few failures are not the tool's problem, so they don't go to the model: a `BeavoryError` whose `source` is `"provider"`, `"plugin"` or `"storage"`, storage and ownership errors such as `StorageUnavailable`, and an effect whose outcome is unknown (`RecoveryRequired`). These end the whole execution. See [Handle a failed execution](errors-and-retries.md#handle-a-failed-execution) for how `generate()` and `stream()` report it.

### Retry connection failures

A dropped connection or a timeout often succeeds on a second try. Add `retry` and Beavory calls `execute` again before the model ever sees the failure:

```ts
const fetchPrice = createTool({
  name: "fetch_price",
  description: "Fetch the latest price for a product.",
  inputSchema: z.object({ sku: z.string() }),
  retry: { maxRetries: 2, delayMs: 300 },
  execute: ({ sku }, { signal }) => prices.get(sku, { signal }), // prices is your HTTP client
});
```

`maxRetries` counts extra attempts, so `2` allows three runs in total. `delayMs` is the wait between attempts and defaults to 250 ms.

Only network failures are retried: an error, or an error up to 16 levels deep in its `cause` chain, named `TimeoutError` or with a Node.js network code such as `ECONNRESET`, `ECONNREFUSED` or `ETIMEDOUT`. The full list is in the [createTool reference](../../reference/create-tool.md#errors-and-retries). An HTTP error response that your code turns into an exception is not retried, because the server answered; neither is an `AbortError` or a cancelled execution. Retries happen inside one call: the stream shows one `tool.start` and one `tool.end` however many attempts it took. `retry` doesn't apply to `resume`.

## Run tools at the same time, or one at a time

When the model asks for several tools in one response, Beavory runs up to three at the same time. Change the limit for the whole Agent with `toolConcurrency`:

```ts
const agent = new Agent({ id: "researcher", model, toolConcurrency: 5, tools: { search: searchProducts, get_price: getPrice } });
```

Set `exclusive: true` on a tool that must not overlap other calls, such as one that writes files or changes an order:

```ts
import { writeFile } from "node:fs/promises";

const writeNote = createTool({
  name: "write_note",
  description: "Save a note to disk.",
  inputSchema: z.object({ path: z.string(), content: z.string() }),
  exclusive: true,
  execute: async ({ path, content }) => {
    await writeFile(path, content);
    return { written: path };
  },
});
```

Calls run in the order the model wrote them, in groups. Consecutive ordinary calls form one group and run together, up to the concurrency limit. An exclusive call is a group of its own: the calls before it finish first, it runs alone, and later calls wait until it is done. For the calls `read, read, write_note, read` with the default limit, the two reads run together, then `write_note`, then the last read.

Running at the same time means your tools can interleave. Two calls that read and then update the same record can overwrite each other; mark such a tool `exclusive`, or set `toolConcurrency: 1` to run every call one at a time.

The `maxToolCalls` limit (128 by default) counts calls across the execution. When the model asks for more calls than are left, the extra calls don't run: each gets the result `Execution stopped`, and the execution ends with status `"stopped"`. See [Limits](index.md#limit-how-long-a-run-can-go).

### Side effects and restarts

Beavory saves progress between steps, but that does not make an outside side effect happen exactly once. If the process stops, or the execution is cancelled, while a tool is writing to another system, nobody knows whether the write happened. Make such tools idempotent, for example by sending an idempotency key to the other system, and add `recovery` so Beavory can find out after a restart what happened; see the [createTool reference: recovery](../../reference/create-tool.md#recovery) and [Recover after a crash](#recover-a-tool-call).

## Stop work when the execution is cancelled

`context.signal` is an `AbortSignal` that fires when the execution is cancelled. Pass it to every request your tool makes:

```ts
const fetchReviews = createTool({
  name: "fetch_reviews",
  description: "Fetch the latest reviews of a product.",
  inputSchema: z.object({ sku: z.string() }),
  execute: async ({ sku }, { signal }) => {
    const response = await fetch(`https://reviews.example.com/products/${sku}`, { signal });
    return (await response.json()) as { rating: number; text: string }[];
  },
});
```

When the execution is cancelled while your tool runs, Beavory stops waiting for it at once and records the call as `"interrupted"`. It can't stop your code: a function that ignores the signal keeps running in the background, and its writes still happen even though the execution has already ended. After `agent.abort()`, the model's history gets the result `Tool execution was interrupted. Its effects may already have been applied.`, so a later turn doesn't assume the call succeeded. For a long loop, call `signal.throwIfAborted()` between steps. [Cancel an execution](signals.md#cancel-an-execution) explains the ways to cancel and what each one returns.

## Report progress and stream tool events

A slow tool declares a `progressSchema` and reports progress with `context.progress(progress)`, which takes the schema's input type; a tool without `progressSchema` has no `progress` function, and calling it is a type error. Each call sends a `tool.progress` event with the parsed value, which must be JSON data. A value that does not match the schema throws `InvalidData` (`details.target` is `"progress"`) inside your tool and fails the call. Events reach hooks in call order and all before `tool.end`; a call made after the tool has finished is ignored.

```ts
const importCatalog = createTool({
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

[Streaming](streaming.md) covers the other events, and how to render tool progress from snapshots instead.

## Turn tools off for one run

`disabledTools` takes the names of tools this run may not use. The others stay as they are, and the next run has them all again:

```ts
await agent.generate("Where is my order?", { disabledTools: ["refund_order"] });
```

- **The model does not see the tool.** If it calls it anyway, for example because it used it earlier in the same Thread, the call ends as `denied` and the tool does not run.
- **The list is kept** when the run waits for a person, and when it is recovered after a crash. A `resume` or `recover` with its own `disabledTools` replaces it for the rest of the run; `[]` turns every tool on again. A call that was already allowed goes on.
- **A name the Agent does not have throws `UnknownTool`**, so a misspelled name cannot leave a tool on.
- **A plugin's tools can be named too.** Tools inside [Code Mode](#when-to-move-to-code-mode) are not separate tools of the Agent: turn off `codemode` as a whole.

`session.followUp()`, `session.resume()` and `session.recover()` take the same option, and so do the [client](../client/agents.md) and HTTP. To decide for each call by its arguments, use a hook, as below.

## Run logic around tool calls

Hooks let a [plugin](../../plugins/plugins-and-hooks/index.md) watch, change or block every tool call, including calls to tools you did not write. Hooks need a [Controller](../controller.md): an Agent without one runs no plugins.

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

The full list of payloads is in [Events and hooks](../../reference/events-and-hooks.md#tools-and-checkpoints), and what each hook kind may return is in [Hook kinds](../../reference/plugin.md#hook-kinds).

## Recover a tool call

When the crash happened while a tool was running, its action may or may not have happened: the payment may have gone through, the email may have been sent. Beavory never guesses. Without help, recovery ends the answer as `cancelled` with reason `ToolOutcomeUnknown`, and the model's history gets this tool result in place of the missing one:

```
Tool execution was interrupted. Its effects may already have been applied.
```

The tool does not run again. Input queued behind the answer is kept, so the next message can ask the model what to do, or a person can check the external system.

To let recovery find out what happened, give the tool a `recovery`. Beavory saves the tool's **idempotency key**, an ID for this one call, before the tool runs. After a crash, it passes the key to `reconcile()`, which checks the outside system:

```ts
import { createTool } from "@beavory/core/tool";
import { z } from "zod";

interface Charge { id: string; amountCents: number }
declare const payments: {
  charge(request: { amountCents: number; idempotencyKey: string }): Promise<Charge>;
  findCharge(idempotencyKey: string): Promise<Charge | null>;
};

const chargeOrder = createTool({
  name: "charge_order",
  description: "Charge the customer for an order.",
  inputSchema: z.object({ orderId: z.string(), amountCents: z.number().int() }),
  recovery: {
    idempotencyKey: (_input, { id }) => id,
    reconcile: async ({ key }) => {
      const charge = await payments.findCharge(key);
      if (!charge) return { status: "safeToRetry" };
      return { status: "completed", output: `Charged ${charge.amountCents} cents (${charge.id}).` };
    },
  },
  execute: async ({ amountCents }, context) => {
    // The same ID the key was built from, so the provider deduplicates retries.
    const charge = await payments.charge({ amountCents, idempotencyKey: context.toolExecutionId });
    return `Charged ${charge.amountCents} cents (${charge.id}).`;
  },
});
```

`reconcile()` returns one of three outcomes:

- `{ status: "completed", output }`: the action happened. The output is saved as the tool result, and the answer continues without running the tool.
- `{ status: "safeToRetry" }`: the action did not happen. The tool runs again in the original call's slot, so it does not count as an extra tool call.
- `{ status: "unknown" }`: you cannot tell either. The answer ends with `ToolOutcomeUnknown`, as without `recovery`.

When the outside system keeps data per user, `reconcile()` also receives `scope`, the scope of the Session or run that made the call, such as `{ userId: "user-17" }`. It is `{}` when none was set, as in an app with one user.

Checkpoints do not make outside actions happen exactly once; your idempotency key and `reconcile()` do. For work that a plugin runs, such as a deploy started from a hook, use an **effect** instead: a registered action that Beavory runs at most once per key within a Thread and reconciles the same way. See [Reference: effects](../../reference/plugin.md#effects).

## When to move to Code Mode

Plain tools are the right default. Each call is one round trip: the model calls a tool, reads the whole result, then decides on the next call. [Code Mode](../../plugins/code-mode/index.md) gives the model one tool that runs a short script calling your tools instead.

| Situation | Plain tools | Code Mode |
| --- | --- | --- |
| Up to a few dozen tools | Every definition is in every request; fine | Not needed |
| Many tools, most unused in a given request | Definitions fill the context | The model searches for the tools it needs |
| A task that chains several dependent calls | One model round trip per call | One script, one round trip |
| Large intermediate results | Each one is sent to the model | The script filters them; only its return value reaches the model |
| Approval for individual calls | `context.suspend()` or a `tool.before` hook | Supported; see the Code Mode page |

Your tools stay ordinary `createTool()` tools either way, so you can move later without rewriting them.

## Expand your tools

| Goal | Start here |
| --- | --- |
| Settle a call that was running when the process stopped | [Reference: recovery](../../reference/create-tool.md#recovery) |
| Make a pending approval survive a restart | [Sessions: suspend and resume](../sessions/suspend-and-resume.md) |
| Register tools, block them or ask for approval from a plugin | [Plugins and hooks](../../plugins/plugins-and-hooks/index.md) |
| Give the Agent file and shell tools | [Workspace tools](../../plugins/workspace-tools/index.md) |
| Test tools without a real model | [Reference: Testing](../../reference/testing.md) |

Every option, the tool context and recovery are in the [createTool reference](../../reference/create-tool.md).
