---
title: Input and results
description: "Describe a tool's arguments, return a result and check it with a schema."
---

# Input and results

The model writes a tool's arguments and reads its result, so both are part of your prompt. Schemas tell the model what to send, and check what goes in and out.

## Define the input schema

The model knows only what you tell it: the tool's name, its `description` and its `inputSchema`. Use `.describe()` on any field whose meaning or format isn't obvious from its name, and use enums and limits to narrow what the model may send.

```ts
const searchProducts = defineTool({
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

The schema must be representable as JSON Schema, because that is what the provider receives. A type such as `z.date()`, `z.bigint()` or a custom refinement-only type throws `InvalidConfiguration` from `defineTool()`, when your module loads, not later when the model calls the tool:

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
| `context.suspend(payload)` (or `context.suspend()` without `payloadSchema`) | Nothing yet; the execution pauses | See [Ask the user before continuing](../suspend-and-resume.md#ask-from-a-tool) |

You never set a tool call ID: Beavory binds the result to the call that asked for it. The value must be plain JSON data. A `Date`, a class instance or a function inside it fails the call.

Every tool result stays in the conversation and is sent again with each later model request in the same execution, and in later executions when you continue the conversation. Return what the model needs to decide its next step, not everything your API gave you: a large result costs tokens on every following turn. If your application needs the full data, keep it yourself, keyed by `context.toolExecutionId`, and return a summary.

### Check results with an output schema

Add `outputSchema` when you want the result typed and checked at runtime. This is useful when the data comes from a service you don't control:

```ts
const getPrice = defineTool({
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
// defineTool({ ..., outputSchema: priceResult, ... })
```

The parsed output must also be JSON: a schema whose output is a `Date` or a `bigint` fails with `InvalidData`. The model never sees `outputSchema` itself; it is for your code. The server lists it in `GET /api/agents/:agentId/tools`, and `tool.outputJsonSchema` holds its JSON Schema.
