---
title: Structured output
description: Get a typed, validated JSON answer from an execution by passing an outputSchema to one call, stream the partial object, handle answers that fail the schema, and know what each provider supports.
---

# Structured output

An execution normally ends with an answer in text. When your code needs data instead, such as a category, a list of fields or a summary with sources, pass a Zod schema as `outputSchema` to that call. Tessar asks the model for JSON that matches the schema, checks the answer, and returns the parsed value as `output`, typed from the schema.

## Quickstart

This script sorts a bug report into a category and suggests an owner:

```ts
// triage.ts
import { Agent } from "@tessar/core";
import { OpenAIChat } from "@tessar/openai";
import { z } from "zod";

const agent = new Agent({
  id: "triage",
  model: new OpenAIChat({ apiKey: process.env.OPENAI_API_KEY!, model: process.env.OPENAI_MODEL! }),
  instructions: "You sort bug reports for the support team.",
});

const triage = z.object({
  category: z.enum(["bug", "question", "feature"]),
  assignee: z.string().nullable(),
});

const result = await agent.generate("The export button does nothing.", { outputSchema: triage });
if (result.status !== "completed") throw new Error(result.error?.message ?? result.status);
console.log(result.output); // { category: "bug", assignee: null }, typed { category: "bug" | "question" | "feature"; assignee: string | null } | null
```

Run it with `node --env-file=.env triage.ts` in a project set up as in [Installation](installation.md).

- The provider receives the schema's JSON Schema and is asked for a final answer that matches it. The Agent can still call tools first; only the final answer has to be JSON.
- When the execution completes, Tessar parses the last assistant message as JSON and checks it with the schema. The parsed value (defaults and transforms applied) is `output`.
- `output` is `null` for every status other than `"completed"`, so check `status` first, as above.
- The answer is still a normal assistant message in `result.messages` and in the Thread's history.

## When to use it

| You need | Use |
| --- | --- |
| Data your code reads: fields, a list, a label, a score | `outputSchema` on the call |
| A reply a person reads | No schema: the answer's text ([Agents: read the output](agents.md#read-the-output)) |
| A check on what one tool returns | The tool's own `outputSchema` ([Tools](tools.md#check-results-with-an-output-schema)) |
| A typed decision with probabilities, without an Agent loop | [TypeSafe](typesafe.md) |

## Ask for it per call

`outputSchema` is an option of each call, never of the Agent. One Agent can chat in one call and extract data in the next:

```ts
const reply = await agent.generate("Explain why the export fails.");
reply.output; // null: no schema, a text answer

const report = z.object({ browser: z.string(), steps: z.array(z.string()) });
const fields = await agent.generate("Extract the browser and the steps.", { outputSchema: report });
fields.output; // { browser: string; steps: string[] } | null
```

The types come from the schema you pass; you never write a type argument. `generate()`, the `stream.end` event of `stream()` and the state snapshots all use the call's type. `AgentOutcome<typeof agent>` and `AgentState<typeof agent>` do not know which call made an execution, so their `output` stays any JSON. To name the type of one call's output, use `CallOutput<typeof schema>` ([Types from your Agent](../reference/agent.md#types-from-your-agent)).

Pick the schema, not the options object: `agent.generate(input, { outputSchema: detailed ? long : short })` compiles, while `agent.generate(input, detailed ? { outputSchema: long } : { outputSchema: short })` does not, because TypeScript cannot infer one schema type from a union of two option objects.

The same option works on [Session](sessions-and-threads.md) calls: `session.followUp()`, `session.resume()` and `session.recover()` take `outputSchema` for that one execution. A Session's `state.get()` and `subscribe()` serve every call of the Session, so their `output` is any JSON there too.

## Stream the partial object

While the answer streams, the snapshot's `output` holds the JSON parsed so far, so a UI can fill a form or a card before the answer is done:

```ts
import { stateChanged } from "@tessar/core";

for await (const event of agent.stream("Extract the browser and the steps.", { outputSchema: report })) {
  if (event.type === stateChanged) render(event.payload.state.output); // { browser?: string; steps?: string[] } | { browser: string; steps: string[] } | null
}
```

A partial value is the model's JSON parsed so far, before any check: fields are missing until the model writes them, the last string or array can still grow, and transforms and defaults have not run. Its type is `PartialOutput` of the schema's input side: every key optional at any depth, and enum values and other string literals widened to `string`, because a partial `"bu"` is on its way to `"bug"`. With `z.string().transform((s) => s.length)`, the partial is the string and the completed value the number. The partial goes back to `null` at each model request, and only the value of a completed execution is checked and has the schema's output type. The `stream.started` and `stream.resumed` events carry `structuredOutput`: `null` without a schema, `"object"` or `"wrapped"` with one. See [Streaming: render from snapshots](streaming.md#render-from-snapshots) for the rest of the snapshot.

## Schemas that are not objects

Providers accept only an object at the root of an output schema. An array, enum, string, number, boolean, union or nullable schema is sent wrapped as `{ "value": <schema> }`; the model writes `{ "value": ... }` and Tessar unwraps it, so `output` and the partial `output` are always your schema's own value:

```ts
const tags = await agent.generate("Tag this ticket.", { outputSchema: z.array(z.string()) });
tags.output; // string[] | null
```

Validation issues for a wrapped schema start with the path `value`, because that is what the model was asked for.

## When the answer does not match

An answer that is not JSON or fails the schema (a `.refine()` included) is sent back to the model once: Tessar adds a `user` message that lists the issues (paths and expectations, never the received values; the first 20, then how many more; a listed enum or literal issue names up to 10 allowed values, each cut to 32 characters) and runs another turn. Change how many times with `limits.outputRetries` (default `1`; `0` turns repair off), on the Agent or for one call:

```ts
await agent.generate("Extract the fields.", { outputSchema: report, limits: { outputRetries: 2 } });
```

- The repair message stays in the Thread's history with `metadata: { tessarOutputRepair: true }`. Skip messages whose `metadata?.[OUTPUT_REPAIR_METADATA_KEY]` is `true` (the constant is exported from `@tessar/core`) when you render a conversation.
- A `.refine()` failure is reported to the model only as `custom` at its path, because its message may contain the received value.
- A [signal](executions.md#send-new-information-to-a-running-execution) pending at that moment is delivered in the repair turn, after the repair message.
- Only an answer the model wrote is repaired. An output a plugin produced without a model call (`input.handled`) and a schema whose output is not JSON (a transform to a `Date` or a class) fail at once.
- A repair turn counts toward `maxTurns` and `maxModelAttempts`, and happens only while both have room.

When no repair is left, the execution ends `"failed"` with `InvalidData`, `details.target` `"output"`, and the messages stay in the Thread. `generate()` resolves with that outcome; it does not throw. `recover` cannot retry it (`AlreadyTerminal`): send new input instead, for example a follow-up that asks again. See [Errors](../reference/errors.md#check-an-error).

## Provider support

A new execution whose adapter cannot send structured output rejects with `UnsupportedOption` before a Thread is created.

`@tessar/openai` supports it on both APIs: Responses sends the schema as `text.format`, Chat Completions as `response_format`. Things to know:

- Strict mode is on by default (`strictOutput: true`), so the provider holds the answer to the schema. Strict mode needs every field required: a field made optional with `.optional()` or `.default()` rejects with `UnsupportedOption` at admission. Use `.nullable()` instead, or set `strictOutput: false` in the adapter or plugin options.
- A refusal fails the execution with `ProviderRefusal`, and an answer cut short (token limit or content filter) with `ProviderIncomplete`. These are provider failures and are never repaired.
- With an `outputSchema`, `text.format` (Responses) and `response_format` (Chat) in `modelOptions` are rejected; other settings such as `text.verbosity` are kept.

Details are in [OpenAI: structured output](../../../packages/openai/README.md#structured-output).

## Resume and recover with the same schema

A suspended or interrupted execution continues with the schema it started with, and Tessar cannot store a Zod schema. Pass the same `outputSchema` again on `{ resume }` and `{ recover }` (or none, when it started without one). Here a tool waits for approval ([Tools: ask the user before continuing](tools.md#ask-the-user-before-continuing)) before the Agent reports what it did:

```ts
import { defineTool } from "@tessar/core/tool";

const refundOrder = defineTool({
  name: "refund_order",
  description: "Refund an order after a person approves.",
  inputSchema: z.object({ orderId: z.string() }),
  payloadSchema: z.object({ question: z.string() }),
  responseSchema: z.boolean(),
  execute: ({ orderId }, context) => context.suspend({ question: `Refund order ${orderId}?` }),
  resume: (approved, { orderId }) => ({ orderId, refunded: approved }),
});
const refunds = new Agent({ id: "refunds", model, tools: { refund_order: refundOrder } });
const result = z.object({ orderId: z.string(), refunded: z.boolean() });

const first = await refunds.generate("Refund order 42, then report what you did.", { outputSchema: result });
if (first.status === "suspended" && first.interrupt?.definitionId === "refund_order") {
  const done = await refunds.generate({ resume: { interrupt: first.interrupt, value: true } }, { outputSchema: result });
  done.output; // { orderId: string; refunded: boolean } | null
}
```

Tessar stores a fingerprint of the schema's JSON Schema and of whether it was wrapped. A continuation with a different schema, a missing one, or one where the execution had none rejects with `ResumeIncompatible` before anything runs, and the interrupt stays pending.

## Over HTTP and the client

A client cannot send a Zod schema, so over HTTP the call option is `outputJsonSchema`: a JSON Schema object. The server turns it into a Zod schema with Zod's `z.fromJSONSchema` and runs the call with it as `outputSchema`, so everything above applies: strict mode, wrapping of non-object schemas, repair turns, the partial `output` while streaming, and the fingerprint a continuation must match.

Every call that runs the Agent takes it in `options`: `POST /api/agents/:agentId/generate` and `/stream` with `input`, `resume` or `recover`, and the Session routes `follow-up`, `resume` and `recover`. With [`@tessar/client`](client.md), pass it to `agent.generate()`, `agent.stream()`, `session.followUp()`, `session.resume()` and `session.recover()`:

```ts
import { TessarClient } from "@tessar/client";

const client = new TessarClient({ baseURL: "http://127.0.0.1:4117" });
const triageJsonSchema = {
  type: "object",
  properties: {
    category: { type: "string", enum: ["bug", "question", "feature"] },
    assignee: { type: ["string", "null"] },
  },
  required: ["category", "assignee"],
  additionalProperties: false,
};

const result = await client.getAgent("triage").generate("The export button does nothing.", { outputJsonSchema: triageJsonSchema });
if (result.status === "completed") console.log(result.output); // { category: "bug", assignee: null }
```

The request body the client sends is plain JSON, so any HTTP client can do the same:

```json
{
  "input": "The export button does nothing.",
  "options": {
    "outputJsonSchema": {
      "type": "object",
      "properties": { "category": { "type": "string", "enum": ["bug", "question", "feature"] }, "assignee": { "type": ["string", "null"] } },
      "required": ["category", "assignee"],
      "additionalProperties": false
    }
  }
}
```

- **The output is JSON, not typed.** The client cannot type a schema it only receives at run time, so `output` stays `JsonValue | null`. Check it yourself, or in TypeScript keep a Zod schema that stays within the subset below and send `z.toJSONSchema(schema)` as `outputJsonSchema`, then parse `output` with the same schema.
- **Pass it again to continue.** A `resume` or `recover` of an execution that started with `outputJsonSchema` needs the same schema again, as in [Resume and recover with the same schema](#resume-and-recover-with-the-same-schema); without it, or with another one, the call answers 409 `ResumeIncompatible`.
- **Only `description` reaches the model.** Zod keeps a schema's checks and its `description`s; other annotations such as `title` and `examples` are not sent to the provider.

Over HTTP, a schema may use only the JSON Schema subset that providers accept for structured output. The server checks it before anything runs; a schema outside these rules answers 400 `InvalidRequest` with a message that names `options.outputJsonSchema` and the first keyword and path at fault, and no model is called. In-process `outputSchema` has none of these restrictions: a Zod schema with `.regex()`, `.default()` or a recursive `z.lazy()` works there as described above.

| Keyword | Allowed value |
| --- | --- |
| `type` | one type name (`string`, `number`, `integer`, `boolean`, `object`, `array`, `null`), or exactly `[name, "null"]` |
| `properties` | an object whose values are schemas |
| `required` | an array of strings |
| `additionalProperties` | a boolean or a schema |
| `items` | one schema |
| `anyOf` | only the nullable form: exactly two schemas, one of them `{ "type": "null" }` (with at most a `description`); only `description` and `title` may sit beside `anyOf` in the same schema, and at the root also `$schema` and `$defs`, as `z.toJSONSchema()` writes them for a nullable root |
| `enum` | 1 to 1000 strings |
| `const` | a JSON scalar: a string, number, boolean or `null` |
| `description`, `title`, `format` | strings |
| `minimum`, `maximum`, `exclusiveMinimum`, `exclusiveMaximum`, `multipleOf` | numbers (`multipleOf` above 0) |
| `minLength`, `maxLength`, `minItems`, `maxItems` | non-negative integers |
| `$ref` | only `#/$defs/<name>`; the server never fetches a URL |
| `$defs` | at the root only: an object whose values are schemas |
| `$schema` | at the root only, and only `"https://json-schema.org/draft/2020-12/schema"` (what `z.toJSONSchema()` writes) |

Any other keyword is rejected, among them `pattern` and `patternProperties` (a client's regular expression checked against a long answer could stall the server), `definitions`, `propertyNames`, `oneOf`, `allOf`, `not`, `if`/`then`/`else`, `prefixItems`, `default` and `examples`. `anyOf` is limited to the nullable form and `enum` to strings and kept apart from other keywords because a failed answer is checked against every union branch and every literal, and each failed branch keeps its own issues for every element of an array. For a tagged union, a number enum or a mixed enum, run the Agent in-process with a Zod `outputSchema`. The schema must also stay within these limits:

| Rule | Limit |
| --- | --- |
| The value is a JSON Schema object | an array, a string, `null` or a boolean schema (`true`) is rejected |
| Serialized size | at most 65536 bytes of UTF-8 JSON, counted with every `$ref` replaced by its target, so a small schema whose `$ref`s fan out is measured at its full size |
| Nesting | at most 32 levels of JSON objects and arrays, counting the root and one level for each `$ref` followed |
| No cycles | a `$ref` that leads back to itself, directly or through others, is rejected, so a recursive schema such as a tree cannot be sent |
| No `__proto__` name | a property or `$defs` entry named `__proto__`, or `__proto__` in `required`, is rejected: Zod's object parse ignores that key, so the provider would be told it is required and the output would drop it |

A schema that passes can still fail at admission, for example with `UnsupportedOption` when the provider's strict mode needs a field to be required.

## Related

- [HTTP API: execution options](../reference/http-api.md) and [client reference: `ExecutionOptions`](../reference/client.md)
- [Agent reference: `outputSchema`](../reference/agent.md#agentcalloptions), [`limits.outputRetries`](../reference/agent.md#limits) and [StreamOutcome](../reference/agent.md#streamoutcome)
- [Session reference: `followUp()`](../reference/session.md#followup) and [`state.get()`](../reference/session.md#stateget)
- [Events and hooks: `stream.started`](../reference/events-and-hooks.md#input-and-stream)
- [Errors](../reference/errors.md)
