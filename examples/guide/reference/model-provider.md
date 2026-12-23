---
title: Model providers
description: The ModelAdapter and ModelProviderRegistration contracts for connecting a model API, plus model references, profiles, stream chunks and usage types.
---

# Model providers

A model provider connects Tessar to a model API. Tessar ships [`@tessar/openai`](../integrations/openai.md). For another API, implement `ModelAdapter`: one object that streams a model's answer as chunks. Pass it to an [Agent](agent.md) as its `model`, or register a `ModelProviderRegistration` from a [plugin](plugin.md) so that model references and `session.model.switch()` can create adapters by ID.

## Usage example

```ts
import {
  Agent, AssistantMessage, Controller, MessageCodec, TessarError, normalizeUsage,
  type ModelAdapter, type ModelCallContext, type ModelChunk, type ModelRef, type ModelRequest, type Plugin,
} from "@tessar/core";

class EchoModel implements ModelAdapter {
  readonly ref: ModelRef;
  constructor(modelId = "echo-1") {
    this.ref = { providerId: "echo", modelId };
  }

  withModel(modelId: string): ModelAdapter {
    return new EchoModel(modelId);
  }

  validate(request: ModelRequest): void {
    if (request.model.providerId !== this.ref.providerId)
      throw new TessarError("ModelContextIncompatible", "Not an echo model");
  }

  async *stream(request: ModelRequest, context: ModelCallContext): AsyncIterable<ModelChunk> {
    const last = request.messages.at(-1);
    const said = last?.content.map(part => (part.type === "text" ? part.text : "")).join("") ?? "";
    const reply = `You said: ${said}`;
    const message = MessageCodec.encode(new AssistantMessage(reply));
    const part = { messageId: message.id, partId: "part-0", partIndex: 0 };
    const startedAt = context.now?.() ?? new Date().toISOString();

    yield { type: "text.start", ...part, startedAt, boundary: "observed" };
    yield { type: "text.delta", ...part, delta: reply };
    yield {
      type: "text.end", ...part, startedAt, boundary: "observed",
      endedAt: context.now?.() ?? new Date().toISOString(), status: "completed", text: reply,
    };
    yield {
      type: "response",
      response: { message, usage: normalizeUsage({ inputTokens: 1, outputTokens: 1 }), finishReason: "stop" },
    };
  }
}

// Use the adapter directly...
const direct = new Agent({ id: "echo-direct", model: new EchoModel() });
console.log((await direct.generate("hi")).status);

// ...or register a provider and refer to models by ID.
const echoProvider: Plugin = {
  id: "provider.echo",
  setup(tessar) {
    tessar.models.register({ id: "echo", create: modelId => new EchoModel(modelId) });
  },
};
const agent = new Agent({ id: "echo-agent", model: { providerId: "echo", modelId: "echo-1" } });
const controller = new Controller({ id: "echo-app", agent, plugins: [echoProvider] });
await controller.initialize();
```

## ModelRef

```ts
interface ModelRef { providerId: string; modelId: string; connectionId?: string }
```

Names a model without credentials. Sessions store it and show it as `providerId/modelId`. `connectionId` is a non-secret name for one configured connection, such as one API key and endpoint; keep it stable across restarts so stored Sessions can be restored.

`ModelConnectionDescriptor` (`{ providerId, connectionId, protocol, endpoint }`) describes a connection without secrets. An adapter that sets `connection` has it saved with each Session; restoring a Session whose connection changed throws `ModelContextIncompatible`.

## ModelSelection

```ts
type ModelSelection = ModelAdapter | Model | ModelRef | string;
```

Every place that takes a model accepts it: `new Agent({ model })`, the `model` option of every Agent and Session call, `createSession({ model })` and `session.model.switch(model)`. A string is `"modelId"`, on the provider and connection of the current selection (the Agent's default, or the Session's selected model), or `"providerId/modelId"`. The first segment is the provider id; a model id that itself contains `/` is written after it, e.g. `openai/vendor/model`. `"providerId/modelId"` keeps the current connection when the provider is the current one. `resolveModelSelection(selection, current)` reads a selection the same way; it throws `InvalidConfiguration` for an empty part and for a bare `"modelId"` without a current model, such as an Agent's own default.

A string names a model the Controller's providers create, so a standalone Agent takes one only when its adapter can switch to it (`withModel()`, same provider and connection); any other string throws `InvalidConfiguration` before the call starts. Under a Controller, a string whose provider is not registered throws `MissingProvider`. Both messages name the provider the string was read as and, for a model id with a slash, its spelling after the current provider.

## ModelOptionsMap

```ts
interface ModelOptionsMap {}
type ModelOptionsFor<S> = /* the options type of selection S */;
```

`modelOptions` is typed by the `model` of an Agent or Session call or of `session.model.switch()`, or, on an Agent call without one, by the Agent's default (a Session call without one takes `JsonObject`, since the selected model can change): an adapter instance gives its own `options` type, a `"providerId/modelId"` string or a `ModelRef` whose `providerId` is a literal gives the provider's `ModelOptionsMap` entry, anything else (a bare `"modelId"`, an unknown provider) gives `JsonObject`. Every key is optional. Provider packages declare their entry; `@tessar/openai` declares `openai`:

```ts
declare module "@tessar/core" {
  interface ModelOptionsMap {
    echo: { temperature?: number };
  }
}
```

The types do not change runtime checks: the adapter still validates the options it receives.

## ModelAdapter

| Member | Type | Description |
| --- | --- | --- |
| `ref` (required) | `ModelRef` | The model this adapter calls. |
| `connection` | `ModelConnectionDescriptor` | The connection, without secrets. |
| `options` | `object` | Default request options, such as temperature. Must be JSON data; Tessar snapshots them with `snapshotModelOptions()`. |
| `validate(request)` (required) | `void` | Throws if this adapter cannot serve `request`, for example for another provider. Called before the request is sent. |
| `stream(request, context)` (required) | `AsyncIterable<ModelChunk>` | Calls the model and yields [chunks](#modelchunk). Throw on failure; Tessar marks the error with `source: "provider"`. |
| `withModel(modelId)` | `ModelAdapter` | Same connection, another model. When the adapter is passed directly as the Agent's model, switching a Session to another model ID of the same provider needs it; without it the switch throws `UnsupportedModelSelection`. |
| `effortOptions(level, options)` | `JsonObject` | Maps an effort level such as `"low"` to request options. Needed for `session.model.setEffort()`; without it that throws `UnsupportedOption`. |

An adapter passed as an Agent's `model` is registered as a provider for that Controller automatically.

### ModelRequest

| Field | Type | Description |
| --- | --- | --- |
| `model` | `ModelRef` | The model to call. |
| `instructions` | `Instruction` | System instructions as ordered sections. |
| `messages` | `readonly MessageData[]` | Conversation messages. See [messages](messages.md). |
| `tools` | `readonly ToolDescription[]` | `{ name, description, inputSchema }`, with `inputSchema` as JSON Schema. |
| `options` | `JsonObject` | Request options for this call, over the adapter's `options`. |
| `output` | `ModelOutputFormat` | Optional. Present when the call has an `outputSchema`: `{ name, jsonSchema, strict? }`. Send it as the provider's native JSON Schema output so the final assistant text is JSON matching `jsonSchema`. Tessar sets `name` to `"output"` and never sets `strict`. The Agent loop's requests carry it; an auxiliary request made through `context.models` never gets the call's, and carries `output` only when the plugin sets it. A `context.prepare` hook that removes or changes it fails the execution with `ModelContextIncompatible`. |

An adapter that cannot honor `output` throws `UnsupportedOption` from `validate()`. For a new execution with an `outputSchema`, Tessar calls `validate()` with the first request before the Thread is created, so `generate()` rejects with that error and nothing is stored.

### ModelCallContext

| Field | Type | Description |
| --- | --- | --- |
| `signal` | `AbortSignal` | Aborted when the execution is cancelled. Pass it to your HTTP client. |
| `now()` | `string` | Optional. The runtime clock. Use it for `startedAt` and `endedAt` when present. |
| `prepareRequest(protocol, body)` | `Promise<JsonObject>` | Optional. When present, call it with the encoded JSON body just before sending. It runs `provider.request` hooks and returns the body to send. `ProviderRequest` is the payload those hooks see: `{ model, protocol, attemptId, purpose, body }`. |

## ModelChunk

```ts
type ModelChunk =
  | ModelPartChunk
  | { type: "usage"; usage: ModelUsage }
  | { type: "response"; response: ModelResponse };
```

A stream sends part chunks while the answer arrives, then one `response` chunk with the complete message.

| Part chunk | Fields besides `PartIdentity` (`messageId`, `partId`, `partIndex`) |
| --- | --- |
| `text.start`, `reasoning.start` | `startedAt`, `boundary` |
| `text.delta`, `reasoning.delta` | `delta` |
| `text.end`, `reasoning.end` | `startedAt`, `endedAt`, `boundary`, `status`, `text` |
| `tool.call.start` | `startedAt`, `boundary`, `toolCallId`, `toolName` |
| `tool.call.end` | `startedAt`, `endedAt`, `boundary`, `status`, `toolCallId`, `toolName`, and `arguments` when `status` is `"completed"` |

Rules, checked for every adapter; a violation throws `InvalidModelStream`:

- Every chunk of one call uses the same `messageId`, equal to `response.message.id`.
- Parts start in order: `partIndex` is 0 for the first part, 1 for the next, and so on. Each `partId` is used by one part only.
- A `tool.call.start` carries both `toolCallId` and `toolName` (emit it once the adapter knows both), and `tool.call.end` repeats them.
- A part's `end` repeats its `startedAt`. `boundary` is `"provider"` when the API reported the boundary and `"observed"` otherwise. `status` is `"completed"` or `"interrupted"`.
- Every part ends before `response`. Nothing may follow `response`.

`ModelResponse` is `{ message, usage?, finishReason?, providerRequestId? }`. `message` is the complete assistant message as `MessageData`. A `usage` chunk reports token usage before the response; `response.usage` overrides it.

## ModelProviderRegistration

```ts
tessar.models.register(provider: ModelProviderRegistration): void
```

| Field | Type | Description |
| --- | --- | --- |
| `id` (required) | `string` | Provider ID, matched against `ModelRef.providerId`. Unique per Controller. |
| `create(modelId)` (required) | `ModelAdapter` | Creates an adapter for one model ID. |
| `metadata` | `MetadataResolver` | Fetches profile data: `resolve(ref, { signal }) => Promise<ProfilePatch>`. Used only when the adapter `create()` returns does not implement `Model`. |

A model the Controller obtains by ID, such as `"openai/gpt-4.1"`, takes its profiles from the adapter `create()` returns when that adapter implements `Model`, as `OpenAIChat` does. Otherwise its profile is empty until `refreshProfile()` resolves it through `metadata`. Core holds no model data and never downloads profiles on its own.

## Model and ModelProfile

`Model` is a model handle with a profile: `ref`, `profile()`, `refreshProfile({ signal? })` and the optional `models()`. `profile()` and `models()` are synchronous and perform no I/O; `refreshProfile()` fetches newer data when the model has a source.

`models()` returns the profiles of the models selectable on the same connection; each profile carries its own `providerId` and `modelId`. `session.model.list()` lists the selected model first, then the other models of its `models()`. A model without `models()` lists only itself. `session.model.info()` returns the selected model's `profile()`.

| `ModelProfile` field | Type | Description |
| --- | --- | --- |
| `providerId`, `modelId`, `connectionId?` | `string` | The model. |
| `name` | `string \| null` | Display name. |
| `contextWindow`, `maxInputTokens`, `maxOutputTokens` | `number \| null` | Limits, when known. |
| `capabilities` | object | `tools`, `reasoning`, `structuredOutput`, `imageInput`, `audioInput`, `audioOutput`, each `boolean \| null`. |
| `pricing` | `ModelPricing \| null` | Prices per million tokens: `input`, `output`, `cacheRead`, `cacheWrite`, `reasoning`, in `currency`. |
| `metadata` | `ProfileMetadata` | `completeness`, `freshness`, `fetchedAt`, `sourceRevision` and `provenance` of each field. |

`null` means unknown. `ProfilePatch` is a partial profile that a `MetadataResolver` returns; it is merged over the profile resolved before.

### ProfileResolver

```ts
new ProfileResolver()
```

Builds profiles from a provider's `metadata`, for an adapter that does not implement `Model`. Each profile starts empty, takes the `metadata` patch on every `resolve()`, and stays cached until the next one, up to 1024 profiles. Nothing marks a profile stale by age.

| Method | Returns | Description |
| --- | --- | --- |
| `current(ref, provider)` | `ModelProfile` | The last resolved profile, or an empty one, without I/O. |
| `resolve(ref, provider, signal?)` | `Promise<ModelProfile>` | Fetches through `provider.metadata` and caches. A failed fetch returns the current profile marked `stale`, or `unknown` when nothing was known. |
| `remove(provider)` | `void` | Drops cached profiles of a provider. |
| `clear()` | `void` | Drops every cached profile. |

## Usage

`ModelUsage` has one count per token metric, each `number | null`: `inputTokens`, `uncachedInputTokens`, `outputTokens`, `reasoningOutputTokens`, `cacheReadInputTokens`, `cacheWriteInputTokens` and `totalTokens`. `provenance` says for each whether it came from the `provider`, was `derived`, `estimated` or is `unavailable`. `providerDetails` holds raw JSON from the provider.

| Helper | Description |
| --- | --- |
| `normalizeUsage(counts, providerDetails?)` | Builds a `ModelUsage` from partial counts. Missing counts become `null`; `totalTokens` is derived from input and output when missing. Negative or fractional counts throw `InvalidUsage`. Core re-validates every usage an adapter yields the same way before aggregating it, keeping its provenance for known counts. |
| `aggregateUsage(attempts)` | Sums `{ id, usage }` attempts into a `UsageSummary`: per metric `knownTotal`, `knownAttempts`, `totalAttempts` and `coverage` (`complete`, `partial` or `unavailable`). |
| `tokenMetrics` | The list of metric names (`TokenMetric`). |
| `snapshotModelOptions(options)` | Copies request options as frozen JSON, dropping `undefined`. Functions, symbols, bigints and non-finite numbers throw `InvalidConfiguration`. |

## Related

- [OpenAI integration](../integrations/openai.md)
- [Agent](agent.md)
- [Session](session.md#model)
- [Plugin](plugin.md)
- [Testing](testing.md): `MockModel` is a ready-made adapter for tests.
