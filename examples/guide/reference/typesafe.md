---
title: TypeSafe
description: The TypeSafe client, its constructor and generate() options, question and answer types, call records, retries and errors.
---

# TypeSafe

`TypeSafe` from `@beavory/typesafe` calls the TypeSafe API with your application state and named questions, and returns a typed answer for each question. It is a standalone client: it is not a model for an Agent and needs no Controller or Session. It keeps no task state, so one client can serve every purpose. The [TypeSafe guide](../docs/typesafe/index.md) shows routing and a tool guardrail.

## Usage example

```ts
import { TypeSafe } from "@beavory/typesafe";

const typesafe = new TypeSafe({ model: "jev-latest" }); // reads TYPESAFE_API_KEY

const result = await typesafe.generate({
  state: { message: "I was charged twice." },
  questions: {
    team: { type: "choice", criteria: { billing: "Payments", engineering: "Technical issues" } },
    refund: { type: "noul", instructions: "Does the customer ask for a refund?" },
  },
});

console.log(result.answers.team.choice, result.answers.refund.noul, result.usage);
```

## Constructor

```ts
new TypeSafe<Metadata, MetadataInput>(options?: TypeSafeOptions<Metadata, MetadataInput>)
```

| Name | Type | Default | Description |
| --- | --- | --- | --- |
| `apiKey` | `string` | `TYPESAFE_API_KEY` | Required after the fallback; otherwise `InvalidConfiguration`. |
| `baseURL` | `string` | `TYPESAFE_BASE_URL`, then `https://api.typesafe.ai` | Service root, optionally with a proxy path. The client appends `/v1/systemone`. Credentials, query and fragment are rejected. |
| `model` | `string` | | Default model. A request's `model` overrides it for that call. Without either, `generate()` throws. |
| `timeout` | `number` | `30000` | Milliseconds per HTTP attempt, including reading the body. |
| `maxRetries` | `number` | `3` | Additional attempts. `0` disables retry. |
| `records` | `Records` | | Saves one record per call with the `typesafeCalls` definition, which the constructor registers on it. Pass a plugin's `beavory.storage.records` or `createRecords(backend.records)`. |
| `headers` | `Record<string, string>` | | Extra HTTP headers. The API key and JSON content type cannot be overridden. |
| `metadataSchema` | `z.ZodType<Metadata, MetadataInput>` | | Types `generate()`'s `metadata` as `MetadataInput` and parses it before every request, also when it is left out (async schemas allowed). The record stores the output, which must be a plain JSON object; an `undefined` output stores no metadata. A value that is not a Zod schema is `InvalidConfiguration`. |

`state` and `questions` are not constructor options; passing them throws `InvalidConfiguration`. The client has no `initialize()` or `dispose()` and never closes a backend you pass in.

## generate()

```ts
generate<const Q extends Questions>(request: TypeSafeRequest<Q>, options?: TypeSafeGenerateOptions<MetadataInput>): Promise<TypeSafeResponse<Q>>
// options is required when MetadataInput does not accept undefined
```

| `TypeSafeRequest` field | Type | Description |
| --- | --- | --- |
| `state` (required) | `string \| JsonObject \| JsonValue[]` | The data the questions are about. Pass real values; no templates are expanded. |
| `questions` (required) | `Record<string, Question>` | At least one named question. |
| `model` | `string` | Overrides the client's model for this call. |
| `assets` | `Record<string, ImageAsset>` | Inline images, `{ type: "image", format: "png" \| "jpg" \| "jpeg", data_base64 }`. Requires the `TypeSafe-Danger-Zone-Images: true` header. |

| `TypeSafeGenerateOptions` field | Type | Description |
| --- | --- | --- |
| `id` | `string` | Record ID. Default: a generated UUID. Must be unique in the `typesafe.calls` namespace. |
| `scope` | `Scope` | Saved on the record; filters record reads. |
| `metadata` | `MetadataInput` (optional `JsonObject` without a `metadataSchema`) | Required unless the `metadataSchema` input accepts `undefined`. Saved on the record, after the `metadataSchema` parses it. It does not filter reads. |
| `signal` | `AbortSignal` | Cancels the call, including retry waits. |

None of the options are sent to the API. The response is `{ model, answers, usage: { input_tokens, output_tokens } }` plus any other fields the API returns. `model` can be the resolved name rather than the alias you asked for.

## Questions and answers

| `type` | Question fields | Answer fields |
| --- | --- | --- |
| `noul` | `instructions?`, `criteria?: { true?, false? }` | `noul`: probability of true, 0 to 1 |
| `choice` | `instructions?`, `criteria`: 1 to 255 labelled descriptions | `choice` (one of the `criteria` keys), `confidence`, `probabilities` per key |
| `score` | `instructions?`, `criteria`: 1 to 10 ordered descriptions | `score` (can be fractional), `confidence`, `legend`, `probabilities` |
| `box` | `instructions?`; needs an image asset | `box: { top, bottom, left, right }`, `confidence` (can be `null`) |

Instructions and descriptions can be text, a JSON object or an array. All questions in one call read the same state; there are no global instructions. Answers are keyed by question name, and their type follows the question: a `choice` answer's `choice` is typed as the union of its `criteria` keys. A probability is not a permission; thresholds are your policy.

The request and response follow [TypeSafe's OpenAPI](https://api.typesafe.ai/openapi.json).

## Records

With `records`, each call appends one record with the exported `typesafeCalls` definition (`defineRecord`, namespace `typesafe.calls`), whose schema checks `data` loosely (`request`, `response`, `error` and `metadata` only as plain JSON objects):

| `data` field | Description |
| --- | --- |
| `request` | The request body sent. |
| `response` | The response, or `null`. |
| `status` | `completed`, `failed` or `cancelled`. |
| `error` | `ErrorInfo`, or `null`. HTTP status, body and request ID are in `error.details`. |
| `startedAt`, `endedAt` | ISO times. |
| `attemptCount` | HTTP attempts, including retries. |
| `metadata` | Your `metadata`, or the `metadataSchema` output, when present. Read back as plain `JsonObject`; parse it with the same schema for the typed output. |

API keys and headers are never recorded. Input rejected locally is not sent and not recorded. The record is written after the call. If the write fails, the provider is not called again: a successful call throws the storage error, and when both fail an `AggregateError` holds both.

Read records with `records.get(typesafeCalls, id, { scope })` or `records.list(typesafeCalls, { scope })`. See [State and checkpoints](../docs/storage/records.md#store-independent-records).

## Retries and errors

HTTP 408, 429 and 5xx responses, connection errors and timeouts are retried up to `maxRetries` times. A `Retry-After` or `retry-after-ms` delay of up to 60 seconds is honored; otherwise the wait starts at 500 ms and doubles up to 5 seconds. `timeout` applies to each attempt, so a whole call can take longer. Other errors are not retried.

| Error | When |
| --- | --- |
| `TypeSafeAPIError` | A non-success HTTP status, after any retries. Has `status`, `body` and `requestId`. |
| `TypeSafeResponseError` | A success status with a body that is not a valid answer. Has the raw `body`. |
| `BeavoryError` with `InvalidConfiguration` | Invalid options, request or questions. |
| `BeavoryError` with `InvalidData` | `metadata` that does not match `metadataSchema`; `details` is `{ target: "metadata", issues }`. Nothing is sent or recorded. |

Both TypeSafe errors extend `BeavoryError` with `source: "provider"`; check them with `TypeSafeAPIError.isInstance(error)`. Network errors, timeouts, your abort reason and storage errors are thrown unchanged.

## Related

- [TypeSafe guide](../docs/typesafe/index.md)
- [TypeSafe package README](../../../packages/typesafe/README.md)
- [Plugin](plugin.md): `storage.records`
- [Errors](errors.md)
