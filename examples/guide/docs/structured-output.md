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

The types come from the schema you pass; you never write a type argument. `generate()`, the `stream.end` event of `stream()` and the state snapshots all use the call's type. `AgentOutcome<typeof agent>` and `AgentState<typeof agent>` do not know which call made an execution, so their `output` stays any JSON. To name the type of one schema's output, use `z.output<typeof schema>`.

The same option works on [Session](sessions-and-threads.md) calls: `session.followUp()`, `session.resume()` and `session.recover()` take `outputSchema` for that one execution. A Session's `state.get()` and `subscribe()` serve every call of the Session, so their `output` is any JSON there too.

## Stream the partial object

While the answer streams, the snapshot's `output` holds the JSON parsed so far, so a UI can fill a form or a card before the answer is done:

```ts
import { stateChanged } from "@tessar/core";

for await (const event of agent.stream("Extract the browser and the steps.", { outputSchema: report })) {
  if (event.type === stateChanged) render(event.payload.state.output); // { browser?: string; steps?: string[] } | { ... } | null
}
```

A partial value is not checked: fields are missing until the model writes them, and the last string or array can still grow. Its type is `DeepPartial` of the schema's output (every key optional at any depth). It goes back to `null` at each model request, and only the value of a completed execution is checked. The `stream.started` and `stream.resumed` events carry `structuredOutput`: `null` without a schema, `"object"` or `"wrapped"` with one. See [Streaming: render from snapshots](streaming.md#render-from-snapshots) for the rest of the snapshot.

## Schemas that are not objects

Providers accept only an object at the root of an output schema. An array, enum, string, number, boolean, union or nullable schema is sent wrapped as `{ "value": <schema> }`; the model writes `{ "value": ... }` and Tessar unwraps it, so `output` and the partial `output` are always your schema's own value:

```ts
const tags = await agent.generate("Tag this ticket.", { outputSchema: z.array(z.string()) });
tags.output; // string[] | null
```

Validation issues for a wrapped schema start with the path `value`, because that is what the model was asked for.

## When the answer does not match

An answer that is not JSON or fails the schema (a `.refine()` included) is sent back to the model once: Tessar adds a `user` message that lists the issues (paths and expectations, never the received values) and runs another turn. Change how many times with `limits.outputRetries` (default `1`; `0` turns repair off), on the Agent or for one call:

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

A suspended or interrupted execution continues with the schema it started with, and Tessar cannot store a Zod schema. Pass the same `outputSchema` again on `{ resume }` and `{ recover }` (or none, when it started without one):

```ts
const first = await agent.generate("Refund order 42, then report what you did.", { outputSchema: report });
if (first.status === "suspended") {
  const done = await agent.generate({ resume: { interrupt: first.interrupt!, value: true } }, { outputSchema: report });
  done.output; // typed from report again
}
```

Tessar stores a fingerprint of the schema's JSON Schema and of whether it was wrapped. A continuation with a different schema, a missing one, or one where the execution had none rejects with `ResumeIncompatible` before anything runs, and the interrupt stays pending.

## Related

- [Agent reference: `outputSchema`](../reference/agent.md#agentcalloptions), [`limits.outputRetries`](../reference/agent.md#limits) and [StreamOutcome](../reference/agent.md#streamoutcome)
- [Session reference: `followUp()`](../reference/session.md#followup) and [`state.get()`](../reference/session.md#stateget)
- [Events and hooks: `stream.started`](../reference/events-and-hooks.md#input-and-stream)
- [Errors](../reference/errors.md)
