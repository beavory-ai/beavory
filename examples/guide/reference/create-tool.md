---
title: createTool
description: createTool defines a typed tool the model can call, with input and output validation, progress, suspension, resume, retry and recovery.
---

# createTool

`createTool()` returns a `Tool`: a name, a description, a Zod input schema, an optional Zod output schema and an `execute` function. Register it on an [Agent](agent.md) or from a plugin.

```ts
import { createTool, Tool, ToolSuspension } from "@beavory/core/tool";
```

The same exports are also available from `@beavory/core`.

## Usage example

```ts
import { Agent } from "@beavory/core";
import { createTool } from "@beavory/core/tool";
import { z } from "zod";

const add = createTool({
  name: "add",
  description: "Add two numbers and return their sum.",
  inputSchema: z.object({ a: z.number(), b: z.number() }),
  progressSchema: z.object({ stage: z.string() }),
  execute: ({ a, b }, context) => {
    context.signal.throwIfAborted();
    context.progress({ stage: "calculating" });
    return { sum: a + b };
  },
});

const agent = new Agent({ id: "calculator", model, tools: { add } });
```

## Signature

```ts
function createTool<I, R, O, S, C, P, Y>(
  definition: ToolDefinition<I, R, O, S, C, P, Y>,
): Tool<I, R, O, S, C, P, Y>
```

Every type parameter is inferred from the definition; you never write one. `I` is the parsed input, `O` what `execute` returns, and `R`, `S`, `C`, `P` and `Y` are the `responseSchema`, `outputSchema`, `contextSchema`, `progressSchema` and `payloadSchema` (`undefined` when not declared).

`new Tool(definition)` is equivalent.

## ToolDefinition

| Name | Type | Default | Description |
| --- | --- | --- | --- |
| `name` (required) | `string` | | Tool name. The key in `AgentTools` overrides it. Must be unique across the Agent and plugins. |
| `description` (required) | `string` | | Shown to the model. |
| `inputSchema` (required) | `z.ZodType<I>` | | Validates the model's arguments. Converted to JSON Schema for the provider; a schema JSON Schema cannot represent (such as `z.date()`) throws `InvalidConfiguration` when the tool is created. |
| `contextSchema` | `z.ZodType` | | Parses the execution's `context` for this tool. Like `inputSchema`, it must be representable as JSON Schema. The parsed value is `context.context` in `execute` and `resume`; a tool without it has no `context` key. A context it rejects fails at admission with `InvalidData` (`details.target` `"context"`, `details.tool` the tool name), before any model call; a continuation (resume or recover) is checked against the context it will use, the new one or the stored one. Changing it does not change the tool's `configurationId`. |
| `outputSchema` | `z.ZodType` | | Validates every result of `execute` and `resume` except a suspension. See [output schema](#output-schema). |
| `execute` (required) | `(input: I, context: ToolExecutionContext) => ToolResult \| Promise<ToolResult>` | | Runs the tool with parsed input. With `outputSchema`, returns `z.input<outputSchema>` or a suspension. |
| `progressSchema` | `z.ZodType` | | Validates each `context.progress()` value. `progress` exists only on a tool that declares it. |
| `payloadSchema` | `z.ZodType` | | Validates the payload given to `context.suspend()`, which exists only with `responseSchema`. Without it, `suspend()` takes no payload and the interrupt payload is `null`. A changed payload shape makes a waiting call `ResumeIncompatible`. |
| `responseSchema` | `z.ZodType` | | Validates the answer to a suspension; a mismatch rejects the resume with `InvalidData` (`details.target` is `"response"`). Required when the tool has `resume`, or `createTool` throws `InvalidConfiguration`, and to suspend at all: a tool without it is not resumable, has no `context.suspend`, and a suspension it returns anyway fails the call with `InvalidConfiguration`. Like `inputSchema`, it must be representable as JSON Schema. |
| `resume` | `(response: z.output<responseSchema>, input: I, context: ToolExecutionContext) => ToolResult \| Promise<ToolResult>` | | Turns the answer into the result, or suspends again. Without it, the validated answer is the result. With `outputSchema`, returns `z.input<outputSchema>` or a suspension. |
| `retry` | `{ maxRetries: number; delayMs?: number }` | | Retries recognized connection and timeout errors. `maxRetries` counts extra attempts; `delayMs` defaults to `250`. Not applied to `resume`. See [errors and retries](#errors-and-retries). |
| `exclusive` | `boolean` | `false` | Run alone: earlier calls in the turn finish first, later calls wait. |
| `recovery` | `ToolRecovery<I>` | | Reconciles a call whose outcome is unknown after a crash. See [recovery](#recovery). |

### Return values

`execute` and `resume` return a `ToolResult`: `JsonValue | ToolMessage | ToolSuspension`.

| Value | Result |
| --- | --- |
| String | A [`ToolMessage`](messages.md#toolmessage) with a text part. |
| Other JSON value | A `ToolMessage` with a `data` part. |
| `ToolMessage` | Used as is. Leave `toolCallId` unset; Beavory binds it. |
| `context.suspend(payload)` | Suspends the execution and waits for an answer. |
| `undefined` | Error `InvalidToolResult`. |

Text that holds a lone UTF-16 surrogate, such as an emoji cut in half by `slice()`, is stored with U+FFFD in its place. A result that holds U+0000 anywhere, or a lone surrogate outside text parts, cannot be stored and fails with `InvalidToolResult`.

Most thrown errors become a failed tool result (`Tool failed: <message>`) that the model sees, and the execution continues. See [errors and retries](#errors-and-retries).

## Errors and retries

What the model receives for each kind of failure:

| Failure | Model receives | Execution |
| --- | --- | --- |
| Arguments fail `inputSchema` | `Tool failed: ` and the Zod validation issues. `execute` does not run. | Continues |
| The model calls a tool that is not registered | `Tool failed: No registered tool executor` | Continues |
| A `tool.before` hook returns `deny` | The hook's `reason`, or `Tool denied`. The tool execution status is `denied`. | Continues |
| `execute` or `resume` throws | `Tool failed: <message>` | Continues |
| The result fails `outputSchema` | `Tool failed: <InvalidData message>` | Continues |
| The result is `undefined` or holds U+0000 | `Tool failed: <InvalidToolResult message>` | Continues |
| A `BeavoryError` with `source` `provider` or `plugin`, or the code `PluginError` | Nothing | Ends `"failed"` with the error; `generate()` resolves with that outcome |
| A `BeavoryError` with `source` `storage`, or the code `StorageUnavailable` or `RecoveryRequired` | Nothing. The call is recorded `interrupted` | Ends `"interrupted"` (`endedAt: null`, error set); `generate()` resolves with that outcome. Recover it, or in a Session recover or abort it. A `RecoveryRequired` after you cancelled ends `"cancelled"` instead |
| A `BeavoryError` with the code `CommitConflict` or `OwnershipLost` | Nothing | No outcome: the stream ends with `stream.error` and `generate()` throws the error |

A failed call has status `failed` on its tool execution record and on the `tool.end` event, whose `error` holds the full `ErrorInfo` with `source: "tool"` and `toolName`. The model sees the thrown message, so keep secrets out of it. For a problem the model can work around, such as an unknown ID, return a string that says what to do instead of throwing.

```ts
const fetchPrice = createTool({
  name: "fetch_price",
  description: "Fetch the latest price for a product.",
  inputSchema: z.object({ sku: z.string() }),
  retry: { maxRetries: 2, delayMs: 300 }, // up to three runs in total
  execute: ({ sku }, { signal }) => prices.get(sku, { signal }), // prices is your client
});
```

With `retry`, a thrown error is retried only when it, or an error up to 16 levels deep in its `cause` chain, is named `TimeoutError` or has one of the Node.js network codes `EAI_AGAIN`, `ECONNABORTED`, `ECONNREFUSED`, `ECONNRESET`, `EHOSTUNREACH`, `ENETDOWN`, `ENETUNREACH`, `ENOTFOUND`, `EPIPE`, `ETIMEDOUT`, `UND_ERR_BODY_TIMEOUT`, `UND_ERR_CONNECT_TIMEOUT`, `UND_ERR_HEADERS_TIMEOUT` or `UND_ERR_SOCKET`. A property that throws when read counts as no network failure. An `AbortError`, a cancelled execution and the failures that fail the execution are never retried. Other errors, including HTTP error responses your code turns into exceptions, go to the model without a retry. The same rule makes an error's `ErrorInfo.retryable` `true`; see [Errors](errors.md).

## Concurrency and side effects

When the model asks for several tools in one turn, up to three run at the same time. Change that for the whole Agent with `toolConcurrency` on the Agent, for example `toolConcurrency: 1`; see [AgentOptions](agent.md#agentoptions).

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

Beavory saves progress between steps, but that does not make an outside side effect happen exactly once. If the process stops while a tool is writing to another system, the outcome is unknown. Make such tools idempotent, and add [`recovery`](#recovery) so Beavory can check what happened.

## Output schema

Declare `outputSchema` to type and validate what a tool returns. `execute` and `resume` must then return a value the schema accepts (its input type, so fields with defaults may be omitted) or a suspension; returning a `ToolMessage` is a type error.

```ts
const weather = createTool({
  name: "weather",
  description: "Current temperature for a city.",
  inputSchema: z.object({ city: z.string() }),
  outputSchema: z.object({ celsius: z.number(), source: z.string().default("station") }),
  execute: async ({ city }) => ({ celsius: await readTemperature(city), source: "station" }), // readTemperature is your function
});
```

Beavory parses every result except a suspension with `outputSchema` and returns the parsed value, so defaults and transforms apply. A `ToolMessage` or a value that fails parsing throws `InvalidData` with `details: { target: "toolOutput", issues, tool }`. The parsed value is stored as `output` on the tool execution record, on the Session's `state.tools` entry and on `tool.end`; without `outputSchema` it is the JSON value the tool returned, and for a `ToolMessage` result it is `null`. A `recovery.reconcile` result of `status: "completed"` goes through `outputSchema` the same way.

```text
toolOutput does not match its schema: celsius: expected number
```

The message lists field paths and expected types, never the received values. Keys taken from the data (`z.record`, `z.map`, `catchall`) show as `*`, for example `byEmail.*.n: expected number`. Like other tool errors, the model sees `Tool failed: <message>`, you get the full error on the tool execution record, and the call is not retried.

The parsed output must be JSON: a schema whose output is not JSON, such as `z.date()` or `z.bigint()`, fails with `InvalidData`.

A `recovery.reconcile` result marked `completed` is checked against `outputSchema` like any other result.

`tool.outputJsonSchema` is the schema's JSON Schema for its output side (fields with defaults are required; a transformed field has no type, `{}`); it is `undefined` without an `outputSchema`. `GET /api/agents/:agentId/tools` includes it as `outputSchema`.

An Agent used as a tool should normally return text with no `outputSchema`. If it declares one, parse the Agent's output and retry inside `execute`; Beavory's validation is the final guard, not a retry loop.

## ToolExecutionContext

The second argument of `execute` and the third of `resume`, typed from the tool's schemas: `context` exists only with `contextSchema`, `progress` only with `progressSchema`, `suspend` only with `responseSchema`, and it takes a payload only with `payloadSchema`. Written without type arguments, `ToolExecutionContext` is the untyped context a plugin handles, with `progress(value: JsonValue)` and `suspend(payload?: JsonValue)`.

| Name | Type | Description |
| --- | --- | --- |
| `signal` | `AbortSignal` | Aborted when the execution is cancelled. Pass it to I/O. `signal.reason` is the reason of the cancel, or a `BeavoryError` with the code `Cancelled` when the Controller or Agent shuts down. |
| `context` | the parsed `contextSchema` | The tool's part of the execution context. Present only when the tool declares `contextSchema`. |
| `threadId` | `string` | Current Thread. |
| `streamId` | `string` | Current execution. |
| `turnId` | `string` | Current turn. |
| `toolExecutionId` | `string` | ID of this tool execution record. |

### progress()

```ts
progress(value: z.input<typeof progressSchema>): void
```

Present only with `progressSchema`. Parses the value (`InvalidData`, `details.target` `"progress"`, on a mismatch) and emits a `tool.progress` event. Events keep call order and precede `tool.end`; a call after the tool finished is ignored.

### suspend()

```ts
suspend(payload: z.input<typeof payloadSchema>): ToolSuspension // with payloadSchema
suspend(): ToolSuspension // without payloadSchema
```

Present only with `responseSchema`; a suspension from a tool without one fails the call with `InvalidConfiguration`. Returns a suspension to return from `execute` or `resume`. The payload is parsed with `payloadSchema` (`InvalidData`, `details.target` `"payload"`).

### models.stream()

```ts
models.stream(request: ModelRequest): AsyncIterable<ModelChunk>
```

Calls a model; usage is recorded as a nested model attempt. The adapter's default options apply under `request.options`, which are validated like run options; a stream that ends without an assistant `response` fails with `ProviderError`.

### effects.execute()

```ts
effects.execute(definition: EffectDefinition<I, O>, input: z.input<I>, options: { key: string }): Promise<z.output<O>>
```

Runs an effect, defined with `defineEffect()` and registered by a plugin with `effects.register()`, once per key within a Thread. Its output must be JSON: an `outputSchema` such as `z.date()` is accepted by `defineEffect()` but fails with `InvalidData` when the effect runs. See [plugins and hooks](../plugins/plugins-and-hooks/index.md).

### events.emit()

```ts
events.emit<N extends AnyEvent>(definition: N, payload: PayloadOf<N>): Promise<void>
```

Emits a notification event by name, including custom events declared in `EventMap`. Other event kinds throw `InvalidEvent`.

## Suspend and resume

Return `context.suspend(payload)` to ask for input; declare `payloadSchema` to check the payload and `responseSchema`, which a suspending tool requires, to check the answer. Beavory saves the request and emits `stream.suspended` with `payload.interrupt`. `execute` does not run again when the answer arrives; `resume` does.

```ts
const publishReport = createTool({
  name: "publish_report",
  description: "Publish a report after the user approves.",
  inputSchema: z.object({ reportId: z.string() }),
  payloadSchema: z.object({ question: z.string(), reportId: z.string() }),
  responseSchema: z.boolean(),
  execute: ({ reportId }, context) =>
    context.suspend({ question: "Publish this report?", reportId }),
  resume: (approved, { reportId }) =>
    approved ? publish(reportId) : "User declined publication.", // publish is your function
});
```

Answer with [`agent.generate({ resume })`](agent.md#generate) or [`session.resume()`](session.md#resume). An answer that fails `responseSchema` is rejected and the request stays pending. If a waiting tool's name, schemas or owner changed, resuming fails with `ResumeIncompatible`.

## Recovery

`recovery` tells Beavory how to settle a call that was running when the process stopped.

```ts
interface ToolRecovery<I> {
  idempotencyKey(input: I, identity: { id: string }): string;
  reconcile(operation: { id: string; input: I; key: string; scope: Scope }): Promise<ReconcileResult>;
}

type ReconcileResult =
  | { status: "completed"; output: ToolOutput }
  | { status: "safeToRetry" }
  | { status: "unknown" };
```

`idempotencyKey` runs before `execute`; pass the key to the external service. On recovery, `reconcile` reports whether the call finished (`completed`, with its output), never happened (`safeToRetry`, runs again) or cannot be known (`unknown`, recovery stops). `scope` is that of the Session or run that made the call, `{}` without one. Without `recovery`, an interrupted call is `unknown`.

## Tool properties

A `Tool` exposes its configuration as read-only properties: `name`, `description`, `inputSchema`, `inputJsonSchema`, `contextSchema`, `contextJsonSchema`, `outputSchema`, `outputJsonSchema`, `execute`, `progressSchema`, `progressJsonSchema`, `payloadSchema`, `payloadJsonSchema`, `responseSchema`, `responseJsonSchema`, `resume`, `retry`, `exclusive`, `recovery` and `configurationId`. `resume` is set only when the definition has `resume` or `responseSchema`. `checkResult(value)` parses a result with `outputSchema` the way Beavory does (a suspension passes, no schema returns the value) and throws `InvalidData` (`details.target` `"toolOutput"`) on a mismatch. `checkContext(value)` parses an execution context with `contextSchema` the way Beavory does when the tool starts and at admission: it returns the tool's parsed context, or throws `InvalidData` (`details.target` `"context"`, `details.tool` the tool's name), also when the tool has no `contextSchema`. `checkProgress(value)` and `checkPayload(value)` apply the same rules as `context.progress()` and `context.suspend()`: they return the parsed value, or throw `InvalidData` with `details.target` `"progress"` or `"payload"`; `checkPayload` throws `InvalidConfiguration` when the tool has no `responseSchema`. Without a `payloadSchema`, `checkPayload` accepts only `undefined` or `null` and returns `null`. A `ToolSuspension` a tool returns without `context.suspend()` is checked the same way, so its payload must match `payloadSchema` or be `null`.

## Related

- [Tools guide](../docs/agents/tools.md)
- [Agent](agent.md)
- [Messages](messages.md)
- [Events and hooks](events-and-hooks.md)
