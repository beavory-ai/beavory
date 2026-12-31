---
title: Agent
description: The Agent class owns a model, instructions, tools and the agent loop, and runs executions with or without a Controller.
---

# Agent

`Agent` runs the agent loop: call the model, run the tools it asks for, feed the results back, repeat. It runs on its own with an executable model instance. Attach it to a [Controller](controller.md) for plugins, storage and Sessions.

## Usage example

```ts
import { Agent } from "@beavory/core";
import { OpenAIChat } from "@beavory/openai";

const agent = new Agent({
  id: "assistant",
  model: new OpenAIChat({
    apiKey: process.env.OPENAI_API_KEY!,
    model: process.env.OPENAI_MODEL!,
  }),
  instructions: "You are a concise assistant.",
  limits: { maxTurns: 8 },
});

const result = await agent.generate("Explain what an agent loop does.");
if (result.status !== "completed") throw new Error(`${result.status}: ${result.error?.message}`);
console.log(result.text);
```

## Constructor

```ts
new Agent(options: AgentOptions)
```

### AgentOptions

| Name | Type | Default | Description |
| --- | --- | --- | --- |
| `id` (required) | `string` | | Non-empty ID. Only one live Agent per ID is allowed in a process. Its literal type is kept, so `Beavory.getAgent()` and the client look the Agent up by it. |
| `model` (required) | [`ModelSelection`](model-provider.md#modelselection) | | Default model. Standalone execution needs an executable `ModelAdapter`, such as `OpenAIChat`. A `ModelRef` (`{ providerId, modelId, connectionId? }`) or a `"providerId/modelId"` string is resolved by the Controller's providers; a bare `"modelId"` has no model to take a provider from and throws `InvalidConfiguration`. |
| `instructions` | `string \| Instruction` | `""` | System instructions. Build ordered sections with `buildInstruction([{ id, content, order? }])`. |
| `limits` | `Partial<StreamLimits>` | `{ maxTurns: 32, maxModelAttempts: 64, maxToolCalls: 128, outputRetries: 1 }` | Per-execution loop limits. Values must be integers of at least 1; `outputRetries` may be 0. An `undefined` value leaves that limit at its default. |
| `tools` | `AgentTools` | `{}` | Tools keyed by the name the model sees, created with [`createTool`](create-tool.md). A tool with a `contextSchema` must be satisfied by this Agent's `contextSchema` output; otherwise its entry is a type error naming it (`tool <alias> needs context the Agent does not provide`), including on an Agent without `contextSchema`. |
| `toolConcurrency` | `number` | `3` | Positive integer. Limits concurrent tool calls in one turn. |
| `contextSchema` | Zod schema | | Checks every execution's `context` when it is admitted. The parsed value (defaults applied) is what hooks see and the checkpoint stores. Read it back as `agent.contextSchema`, `undefined` when not set, and its input side as frozen JSON Schema as `agent.contextJsonSchema`, `null` when not set; the server's Agent descriptor sends it. It also types `context` in calls: see [Types from your Agent](#types-from-your-agent). |

The constructor throws `InvalidConfiguration` for invalid limits, tool values, `toolConcurrency` or a `contextSchema` that is not a Zod schema or whose input JSON Schema cannot represent (such as `z.date()`), `MissingModel` without a model and `RegistrationConflict` for a duplicate live ID.

### Limits

`StreamLimits` counts per execution: `maxTurns` (model responses, each with the tool calls it requested), `maxModelAttempts` (model requests, including auxiliary calls made through `context.models`, for example from a tool), `maxToolCalls` and `outputRetries` (repair turns after a final answer fails the call's `outputSchema`; `0` turns repair off). Reaching a limit in the loop ends the execution with status `"stopped"`; the `stream.end` event's `reason` is `"MaxTurns"`, `"MaxModelAttempts"` or `"MaxToolCalls"`, exported as `STOP_REASON.MAX_TURNS`, `STOP_REASON.MAX_MODEL_ATTEMPTS` and `STOP_REASON.MAX_TOOL_CALLS`. Running out of `outputRetries` is different: the answer still fails its schema, so the execution ends `"failed"` with `InvalidData` (`details.target` `"output"`). An auxiliary model call made after the attempt budget is spent throws `StreamLimit` instead.

### buildInstruction()

```ts
buildInstruction(sections: readonly { id: string; content: string; order?: number }[]): Instruction
```

Returns `{ sections }` sorted by `order` (an omitted `order` counts as `0`), with IDs breaking ties. Section IDs must be unique, `content` must be a string and `order` a finite number; otherwise it throws `InvalidConfiguration`. `normalizeInstruction(value?)` turns a string into an `Instruction` with one section, `"default"`, and sorts and checks an existing one. Plugins can add sections at any position without editing yours.

## Properties

| Name | Type | Description |
| --- | --- | --- |
| `id` | `string` | The Agent ID. |

## Methods

### generate()

```ts
generate(input: AgentInput, options?: AgentCallOptions): Promise<AgentOutcome<typeof agent, CallOutput<typeof options.outputSchema>>>
```

Runs one execution until it ends or suspends, and resolves with the outcome, the same object as the stream's last `stream.end` or `stream.suspended` event, whatever its status: a provider failure resolves with `status: "failed"` and `error` set (`source: "provider"`), a cancel with `"cancelled"`, and a tool whose outcome is unknown with `"interrupted"`. Rejects only when the execution has no outcome: invalid options, a `signal` already aborted before admission (`Cancelled`), or a `stream.error` such as `StorageUnavailable` or `OwnershipLost`, with that event's error. Check `status` as well as catching.

The first argument says what to run:

| Input | Runs |
| --- | --- |
| `string \| MessageData \| readonly MessageData[]` (`StartInput`) | A new execution on a new Thread. A string becomes a [`HumanMessage`](messages.md). |
| `{ resume: { interrupt, value } }` (`ResumeTarget<typeof agent>`) | Answers a pending interrupt, such as a suspended tool, and continues the same execution. `interrupt` is `outcome.interrupt` or `event.payload.interrupt` from `stream.suspended` (only its `id` and `threadId` are read); a tool validates `value` with its `responseSchema`. The type pairs each interrupt with its answer: `value` is the input of the `responseSchema` of the interrupt's `definitionId`, so with several interruptions, narrow `interrupt` first ([Types from your Agent](#types-from-your-agent)). |
| `{ recover: { threadId, streamId } }` (`RecoverTarget`) | Continues an execution that stopped without an outcome, such as an `"interrupted"` one or one left running by a crashed process, or retries a `"failed"` one from its last saved step while it is still the Thread's latest work ([Retry a failed execution](../docs/agents/errors-and-retries.md#retry-a-failed-execution)). Needs a [Controller](controller.md): a standalone Agent throws `RecoveryUnsupported`. |

```ts
const first = await agent.generate("Delete the old branch.");
if (first.status === "suspended") {
  const done = await agent.generate({ resume: { interrupt: first.interrupt!, value: true } });
  console.log(done.status);
}
```

A start input begins a new Thread with no earlier history. To continue a conversation, pass earlier messages yourself or use a [Session](session.md).

Without a Controller, only executions this Agent still holds in memory can be resumed; others fail with `ThreadNotFound`. An unfinished execution that a Session owns fails with `StreamNotFound` for `resume` and `recover`, like `abort()`, also after a restart or once that Session is closed: continue it with [`session.resume()`](session.md#resume) or `session.recover()` so the Session's state and queue stay current. The owner is stored with the execution: whoever continues it last, this Agent's own call or a Session. Passing both `resume` and `recover`, `id` with either, a `recover` that is not an object or has any key besides `threadId` and `streamId`, a `resume` that is not an object with an `interrupt` object, or a `resume` without `value` throws `InvalidConfiguration` before anything runs.

### stream()

```ts
stream(input: AgentInput, options?: AgentCallOptions): AgentStream<typeof agent, CallOutput<typeof options.outputSchema>, ...>
```

Runs the same input as `generate()` and returns a [`Stream`](#stream-handle) of events. A continuation keeps the stream ID of the execution it continues. See [streaming](../docs/agents/streaming.md) for the event order.

```ts
import { stream, text } from "@beavory/core";

const run = agent.stream("Review this repository.", { id: "review-42" });
for await (const event of run) {
  if (event.type === text.delta) process.stdout.write(event.payload.delta);
  if (event.type === stream.end) console.log(event.payload.status);
}
```

### abort()

```ts
abort(streamId: string, options?: { reason?: string; scope?: Scope }): Promise<void>
```

Cancels a running or suspended execution started or continued by `stream()` or `generate()`. `reason` defaults to `"Cancelled"`, and an empty `reason` records it too, as a `signal` aborted with one does. Throws `InvalidData`, before anything stops, for a `reason` that cannot be stored, because it holds U+0000 or a lone surrogate; `AlreadyTerminal` for an execution that already ended and is stored, on a Controller-bound Agent, in `scope`; `Disposed` for a stored one after the Controller is disposed; `StreamNotFound` for unknown IDs, another Agent's executions, executions outside `scope` and executions owned by a Session (use [`session.abort()`](session.md#abort)). A Controller-bound Agent also cancels its own executions that only storage holds: one that ended `interrupted`, or one a restarted or other process left waiting or cut off. Nothing is recovered for it, so the tools and plugins it used may be missing. It rejects with `OwnerActive` while another process runs the execution or, after a crash, until that process's lease expires (up to 30 seconds), and with `CommitConflict` when another process continued it meanwhile; neither changes anything. An execution that is registered but not admitted yet, for example one still waiting for its Thread, is cancelled once it is admitted: the call waits for the admission, and resolves without error if the execution ends before it. `stream.abort(reason)` on the handle does the same for one stream. Resolves once the cancellation is committed: the stored stream record and the `stream.end` event already show the final status, which is `completed` if the run finished first, and an execution that was suspended is already cancelled. Rejects with the error when the end could not be stored, such as `StorageUnavailable`, or `OwnershipLost` when another process took the Thread over. An abort that arrives while one of the execution's awaited hooks is running, or that a hook of the same execution awaits, resolves once the cancel is accepted, not committed, because the execution cannot end until that hook returns. Handlers of per-delta events count: with a plugin that does I/O on `text.delta` or `reasoning.delta`, such as a logging or tracing plugin, an abort during model streaming often resolves before the commit.

### sendSignal()

```ts
sendSignal(options: SendSignalOptions): Promise<void>
```

Adds a user message to a running execution. It applies before the next model request. The promise resolves when the input is accepted in memory, not when the model answers.

| Name | Type | Default | Description |
| --- | --- | --- | --- |
| `streamId` or `threadId` (required) | `string` | | Exactly one target. A `threadId` target requires a Controller and a live Session that has the Thread selected. |
| `content` (required) | `string \| readonly ContentPart[]` | | Message content. See [content parts](messages.md#content-parts). |
| `persist` | `boolean` | `true` | Save the signal in Thread history. |
| `tagName` | `string` | | Wrap the content in an XML element with this name. |
| `attributes` | `Record<string, string \| number \| boolean>` | | XML attributes. Requires `tagName`. |
| `metadata` | `JsonObject` | | Message metadata. |
| `scope` | `Scope` | | Only deliver if the Thread matches this scope. |

```ts
await agent.sendSignal({
  streamId: "review-42",
  content: "The CI checks have passed.",
  tagName: "notification",
  attributes: { source: "ci" },
});
```

### listTools()

```ts
listTools(): readonly Tool[]
```

Tools from the constructor, before plugin tools or execution-time selection.

### getModel()

```ts
getModel(): ModelSelection
```

The default model, as given to the constructor (a string stays a string). Per-call overrides do not change it.

### getInstructions()

```ts
getInstructions(): Instruction
```

The base instructions as `{ sections }`, before hook transformations.

### getLimits()

```ts
getLimits(): StreamLimits
```

The configured limits, including defaults.

### shutdown()

```ts
shutdown(): Promise<void>
```

Closes the Agent: aborts running executions, cancels retained standalone executions and releases the ID. Later calls fail with `Disposed`. `controller.dispose()` calls it for you.

## Execution options

### AgentCallOptions

Options for `generate()` and `stream()`.

| Name | Type | Default | Description |
| --- | --- | --- | --- |
| `id` | `string` | generated | Stream ID of a new execution. Must not be in use by this Agent. Not accepted with `{ resume }` or `{ recover }`, where it is a type error. |
| `model` | [`ModelSelection`](model-provider.md#modelselection) | Agent default | Model for this execution. A string is read against the Agent's default: `"modelId"` keeps its provider and connection, `"providerId/modelId"` names a provider. On a continuation, the execution keeps using it for the rest of its turns; without one, a continuation keeps the model it had. A standalone Agent needs an adapter instance or a model ID its adapter can switch to with `withModel()`: another provider's string throws `InvalidConfiguration` and a `ModelRef` `MissingProvider`, both before any provider call. |
| `modelOptions` | [`ModelOptionsFor<typeof model>`](model-provider.md#modeloptionsmap) | adapter options | Provider options for this execution. Top-level keys replace the adapter's values; nothing is deep-merged. On a continuation, the given keys replace the stored options for the rest of the execution; switching to another provider or connection first drops the stored options. |
| `scope` | `Scope` | `{}` | On a new execution, the scope stored on its Thread; on a continuation, a filter: it continues only when the Thread matches (`ThreadNotFound` otherwise). `Scope` is `Record<string, string \| number \| boolean>`. |
| `context` | `ContextInput<typeof agent>` | | Required on a new execution when the Agent's `contextSchema` has a required key; then the options argument itself is required. Execution data, checked by the Agent's `contextSchema` (or as a plain JSON object without one) before any Thread is touched; an invalid value rejects with `InvalidData` and `details.target` `"context"`. Hooks read it as `context.context`. It is stored in the checkpoint while the execution lives, so a continuation without `context` keeps it, and one with `context` replaces it; a [decision a hook already made](../docs/sessions/errors-and-retries.md#recover-an-answer) under the old one stays. Every checkpoint the execution writes stores it, and they stay in the Thread's history (`listCheckpoints`, `getCheckpoint` and the HTTP checkpoint routes) until the Thread is deleted, and in the database until you `purge()` it; only the `Terminal` checkpoint has `execution: null`. Do not put secrets in it. |
| `signal` | `AbortSignal` | | Aborts the execution while it runs. Once it stores a question for a person, the signal does nothing; [`abort()`](#abort) cancels it. See [Cancel an execution](../docs/agents/signals.md#cancel-an-execution). |
| `outputSchema` | Zod schema | | Structured output for this execution only; an Agent has no default schema, so one Agent can chat in one call and extract data in the next. Every model request of the Agent loop carries its JSON Schema (the schema's input side) as `output`, and the provider is asked for a final answer that is JSON. When the execution completes, Beavory parses the last assistant message's text as JSON and then with the schema; the parsed value is the outcome's `output`, `RuntimeState.output` and the stored `StreamRecord.output`. Text that is not JSON or fails the schema (a `.refine()` included) is sent back to the model: Beavory adds a `user` message that lists the issues (paths and expectations, never the received values) and asks for the JSON again, then runs another turn. The message is part of the Thread's history, with `metadata: { beavoryOutputRepair: true }` (exported as `OUTPUT_REPAIR_METADATA_KEY`) so a UI can hide it. A signal pending at that moment is delivered in the same repair turn, after the repair message. A `.refine()` failure is reported only as `custom` at its path, because its message may contain the received value, so the model learns where the rule failed but not which rule. This happens at most `limits.outputRetries` times (default 1), only for an answer a model turn wrote and only while a turn and a model attempt remain; after that, the execution ends `"failed"` with `InvalidData` (`details.target` `"output"`), and its messages stay in the Thread. Provider refusals and truncated answers are provider failures and are never repaired. Any status other than `"completed"` has `output: null`, and so does every execution without an `outputSchema`, which sends no `output`. A schema whose root is not an object (array, string, number, boolean, enum, union, nullable) is sent wrapped as `{ "value": <schema> }` with `required: ["value"]` and `additionalProperties: false`, because providers take only object roots; the model writes `{"value": ...}`, and Beavory unwraps it, so `output` and the partial `RuntimeState.output` are always the schema's own value; an answer without `value` fails `InvalidData`. For a non-object schema the model answers `{ "value": ... }`, so issue paths start with `value`. A root that parses to `undefined` (an optional schema) stores `null`. The parsed value must be JSON, so a schema whose output is a `Date` or a class always fails, at once and without a repair turn. When a plugin handles the input without a model call (`input.handled`), the handled output still needs a JSON assistant message, or the execution ends `"failed"` with `InvalidData` (`details.target` `"output"`). For a new execution, an adapter that cannot send structured output rejects the call with `UnsupportedOption` before a Thread is created. A `resume` or `recover` must pass the schema the execution started with again (or none, when it started without one); a different schema, a missing one or one where the execution had none rejects with `ResumeIncompatible` before anything runs. An output failure cannot be retried with `recover` (`AlreadyTerminal`); send new input. Session `followUp()`, `resume()` and `recover()` take it the same way. A value that is not a Zod schema throws `InvalidConfiguration`. With `@beavory/openai`, strict mode is on by default, so every field must be required: use `.nullable()` instead of `.optional()` or `.default()`, or set `strictOutput: false` (see [OpenAI structured output](../../../packages/openai/README.md#structured-output)). |
| `limits` | `Partial<StreamLimits>` | Agent limits | Overrides `maxTurns`, `maxModelAttempts` or `maxToolCalls` (integers of at least 1) or `outputRetries` (an integer of at least 0) for this execution. On a continuation, the given keys replace the stored limits for the rest of the execution. An `undefined` value is ignored. Any other key throws `InvalidConfiguration`. |
| `disabledTools` | `readonly string[]` | none | Names of tools, a plugin's too, that this execution does not offer to the model; a call to one ends `denied` without running. Stored with the execution, so a continuation keeps it; one given there replaces it for the rest of the execution, and a call that was already allowed goes on. A name the Agent does not have throws `UnknownTool`, anything but an array of strings `InvalidConfiguration`. See [Turn tools off for one run](../docs/agents/tools.md#turn-tools-off-for-one-run). |

`options` is a type error when omitted while `context` is required. On `{ resume }` and `{ recover }`, the options take no `id` and `context` stays optional (`ContinuationCallOptions`). With an input typed as the wide `AgentInput` (a start or a continuation), the required-context check cannot apply at compile time, and a start input without `context` fails at run time with `InvalidData`.

## Types from your Agent

An Agent's types come from the schemas you give it; you never write a type argument. Name them with these aliases over `typeof agent`:

| Alias | Type |
| --- | --- |
| `ContextInput<typeof agent>` | What calls pass as `context`: the `contextSchema` input, `JsonObject` without one. |
| `ContextInputOf<typeof schema>` | The same from a schema instead of an Agent: `z.input` of a Zod schema, `JsonObject` for `undefined`. Use it where the Agent does not exist yet, such as a helper that builds the `context` for a `contextSchema` it shares with the Agent. |
| `ContextOutput<typeof agent>` | What hooks and tools read: the `contextSchema` output (defaults applied), `JsonObject` without one. |
| `ToolNameOf<typeof agent>` | The union of the tool aliases in `tools` and the tools declared in `ToolMap`. An Agent created without `tools` has none of its own and still lists `ToolMap`'s. |
| `AgentOutcome<typeof agent>` | What `generate()` resolves with and `stream.end` carries. A call's own type is `AgentOutcome<typeof agent, CallOutput<typeof schema>>`, with `output` typed from its `outputSchema` (see `CallOutput` below); the one-argument form types `output` as `JsonValue`. |
| `AgentState<typeof agent>` | The render state. `tools` is a union with one member per tool, discriminated by `toolName`: `progress` is the `progressSchema` output (always `null` without one) and `output` the `outputSchema` output (`JsonValue` without one). |
| `AgentEvent<typeof agent>` | A stream event: `tool.start`, `tool.progress` and `tool.end` are narrowed by `toolName` like the state's tools, `stream.end` and `stream.suspended` carry `AgentOutcome`, `state.changed` carries `AgentState`. Every other event is unchanged. |
| `AgentStream<typeof agent>` | The `Stream` returned by `stream()`, iterating `AgentEvent`. |
| `CallOutput<typeof schema>` | The `output` of a call given `outputSchema: schema`: `z.output` of the schema (without `undefined`, which is stored as `null`), `never` (so `output` is `null`) for a call without one, and `JsonValue` for a schema typed only as `z.ZodType`, or as `z.any()` or `z.unknown()`. `generate()` returns `AgentOutcome<typeof agent, CallOutput<typeof schema>>` and `stream()` an `AgentStream` with the same second argument (and the partial type as the third), which types `stream.end`, `stream.suspended` and the state's `output`. Without them, `AgentOutcome`, `AgentState`, `AgentEvent` and `AgentStream` type `output` as `JsonValue`, because they do not know which call made the execution. See [Structured output](../docs/agents/structured-output.md). |
| `PartialOutput<T>` | The state's `output` while the answer streams, for a schema input `T`: the model's JSON parsed so far, before validation, transforms and defaults. Every object key is optional at any depth, and string literals (enum values) widen to `string` because a string can be cut short. With a call's schema the state's `output` is `PartialOutput<z.input<typeof schema>> \| CallOutput<typeof schema> \| null`. |
| `InterruptOf<typeof agent>` | The interrupt in an outcome, a `stream.suspended` event or the state: one `InterruptView` per tool with a `responseSchema` (`kind: "tool-result"`, `definitionId` the tool alias) and per interruption declared in `InterruptionMap` (`kind: "decision"`). `payload` is the `payloadSchema` output and `response` the `responseSchema` output, each or `null`. With no such tool or interruption it is `never`, so `interrupt` is `null`. |
| `ResumeTarget<typeof agent>` | What `{ resume }` takes: each interrupt of `InterruptOf` paired with the input of its `responseSchema`. |
| `ToolExecutionOf<typeof agent>` | A [Thread](thread.md)'s tool execution record, narrowed by `toolName` with `output` typed like the state's tools. |

Tools and interruptions that plugins register at run time are listed only when the plugin package declares them in `ToolMap` or `InterruptionMap` ([Type plugin tools and interruptions](../plugins/plugins-and-hooks/suspend-and-resume.md#type-plugin-tools-and-interruptions)). An Agent whose tools are not known at compile time, such as one typed as plain `Agent`, keeps the stored types: `InterruptRecord`, `ToolExecutionRecord` and a `value` of any JSON.

```ts
import { Agent, createTool, type AgentOutcome, type ContextInput } from "@beavory/core";
import { z } from "zod";

const lookup = createTool({
  name: "lookup",
  description: "Find the tenant's orders.",
  inputSchema: z.object({ query: z.string() }),
  contextSchema: z.object({ tenantId: z.string() }),
  execute: async ({ query }, ctx) => `${ctx.context.tenantId}: ${query}`, // ctx.context is { tenantId: string }
});

const agent = new Agent({
  id: "support",
  model,
  contextSchema: z.object({ tenantId: z.string(), plan: z.enum(["free", "pro"]).default("free") }),
  tools: { lookup },
});

const context: ContextInput<typeof agent> = { tenantId: "t-1" }; // plan is optional: it has a default
const outcome: AgentOutcome<typeof agent> = await agent.generate("Where is order 42?", { context });
// agent.generate("Where is order 42?") is a type error: tenantId is required.
```

A tool without `contextSchema` has no `ctx.context`.

`switch (interrupt.definitionId)` narrows the interrupt, and with it the answer `resume` accepts:

```ts
const refund = createTool({
  name: "refund",
  description: "Refund an order after approval.",
  inputSchema: z.object({ orderId: z.string() }),
  payloadSchema: z.object({ amount: z.number() }),
  responseSchema: z.object({ approved: z.boolean() }),
  execute: (_input, ctx) => ctx.suspend({ amount: 120 }),
  resume: (answer) => (answer.approved ? "Refunded." : "Refund declined."),
});
const shop = new Agent({ id: "shop", model, tools: { refund } });

const { interrupt } = await shop.generate("Refund order 42.");
switch (interrupt?.definitionId) {
  case "refund":
    console.log(interrupt.payload?.amount); // number
    await shop.generate({ resume: { interrupt, value: { approved: true } } });
    // { approved: "yes" } is a type error: refund's responseSchema takes a boolean.
}
```

These types are compile-time only: a plugin tool or interruption that no `ToolMap` or `InterruptionMap` entry declares can still appear at run time with a name the union does not list, and plugins see the global `StreamEvent` and `StreamOutcome`. A [Controller](controller.md), its [Sessions](session.md) and their [Threads](thread.md) carry the same types.

## Stream handle

`stream()` returns a `Stream`: an `AsyncIterable<AgentEvent<typeof agent>>` with one consumer.

| Name | Type | Description |
| --- | --- | --- |
| `id` | `string \| null` | Stream ID, or `null` until assigned. |
| `threadId` | `string` | Thread of the execution. |
| `handleId` | `string` | ID of this delivery handle. |

### stream.abort()

```ts
stream.abort(reason?: string): void
```

Cancels the execution, like [`agent.abort()`](#abort) with this stream's ID.

A second `for await` on the same stream throws `ConsumerAlreadyAttached`. A consumer that falls behind by more than 512 events or 4 MiB is detached with a `stream.error` event whose `target` is `"consumer"`; the execution keeps running.

## StreamOutcome

`generate()` returns it, and the event that ends a stream carries the same object: `stream.end`, or `stream.suspended` with an extra `checkpointId`. A final `state.changed` snapshot follows that event. `STREAM_OUTCOME_STATUS` holds the values of `status`.

| Name | Type | Description |
| --- | --- | --- |
| `threadId` | `string` | Thread of the execution. |
| `streamId` | `string` | Stream ID. |
| `status` | `StreamOutcomeStatus` | `"completed"`, `"stopped"`, `"failed"`, `"cancelled"`, `"suspended"` or `"interrupted"`. |
| `reason` | `string \| null` | Why the execution stopped or failed, for example `"MaxTurns"`; `null` when it completed. Core's own stop reasons are the values of `STOP_REASON`: `"MaxTurns"`, `"MaxModelAttempts"`, `"MaxToolCalls"`, and `"PolicyStopped"` for a hook that stopped the execution without a reason. |
| `startedAt` | `string` | When the execution started. |
| `endedAt` | `string \| null` | When it ended; `null` while suspended. |
| `messages` | `readonly MessageData[]` | Messages produced by this execution. |
| `text` | `string` | The text of the last assistant message in `messages`; `""` when it has none, such as a call for a tool. |
| `tools` | `readonly StateTool[]` | Every tool run of this execution, in the order the model called them, with the fields of [`state.tools`](session.md#stateget). `progress` is `null` here: it is live only. Narrowed by `toolName`. |
| `output` | `JsonValue \| null` | The parsed structured output of a `"completed"` execution with an `outputSchema`; `null` without one and for every other status. |
| `usage` | `UsageSummary` | Token usage as `{ metrics }`. See [UsageSummary](#usagesummary). |
| `interrupt` | `InterruptRecord \| null` | The pending request when `status` is `"suspended"`. |
| `error` | `ErrorInfo \| null` | Failure data. See [errors](errors.md). |

## UsageSummary

`UsageSummary.metrics` has one entry per token metric: `inputTokens`, `uncachedInputTokens`, `outputTokens`, `reasoningOutputTokens`, `cacheReadInputTokens`, `cacheWriteInputTokens` and `totalTokens`. Each entry has:

| Name | Type | Description |
| --- | --- | --- |
| `knownTotal` | `number \| null` | Sum over the model attempts that reported the metric; `null` when there were attempts and none reported it. |
| `knownAttempts` | `number` | Attempts that reported it. |
| `totalAttempts` | `number` | All model attempts in the execution. |
| `coverage` | `"complete" \| "partial" \| "unavailable"` | Whether all, some or none of the attempts reported it. |

The same summary arrives on `stream.end` when you stream:

```ts
for await (const event of agent.stream("Summarize the plot of Hamlet.")) {
  if (event.type === stream.end) {
    const { inputTokens, outputTokens } = event.payload.usage.metrics;
    console.log(inputTokens.knownTotal, outputTokens.knownTotal);
  }
}
```

## Related

- [Agents guide](../docs/agents/index.md)
- [Streaming guide](../docs/agents/streaming.md)
- [Controller](controller.md)
- [createTool](create-tool.md)
- [Messages](messages.md)
- [Events and hooks](events-and-hooks.md)
