# @beavory/typesafe

Call TypeSafe with typed questions and native answers, using one client for
guardrails, routing, classification, scoring or other application decisions.
Optional Beavory records persist calls for later inspection. No Agent, Controller,
Session or loop is required. Uses native `fetch`; no TypeSafe SDK dependency.

## Install

Node.js >=24.22.1:

```sh
npm install @beavory/core @beavory/typesafe
```

## Generate

```ts
import { TypeSafe } from "@beavory/typesafe";

const typesafe = new TypeSafe({
  apiKey: process.env.TYPESAFE_API_KEY!,
  model: "jev-latest",
});

const router = await typesafe.generate({
  state: { userMessage: "I was charged twice. Please refund me." },
  questions: {
    destination: {
      type: "choice",
      instructions: "Choose the team responsible for this request.",
      criteria: { billing: "Payments and refunds", engineering: "Technical errors" },
    },
  },
});
console.log(router.answers.destination.choice); // typed: "billing" | "engineering"

// Same client, another purpose and context. No task state is retained by it.
const guardrail = await typesafe.generate({
  state: { bash: "rm config.json", policy: "Do not delete configuration files." },
  questions: {
    allowed: { type: "noul", instructions: "Does the command comply with the policy?" },
  },
});
console.log(guardrail.answers.allowed.noul); // probability of true, 0–1
```

`state` and `questions` are required on every `generate()` call. State accepts
text, JSON objects or arrays. Pass actual JavaScript values; Beavory does not
interpret `"{message.user}"` as a variable. Instructions belong to individual
questions. Constructor state/questions defaults and `generate("text")` are not
supported. Set the model in the constructor or in the request; request overrides
do not change the client default. The client never chooses a model implicitly.

The result preserves native `model`, `answers` and `usage` (`input_tokens`,
`output_tokens`), plus additional provider fields. The returned model can be a
resolved name rather than the requested alias. Answers are keyed by question
name. A noul is a probability, not a boolean permission: thresholds and policies
belong to the application.

## Parameters

| Constructor option | Behavior |
| --- | --- |
| `apiKey?: string` | Explicit value, then `TYPESAFE_API_KEY`; required after resolution |
| `baseURL?: string` | Explicit value, then `TYPESAFE_BASE_URL`, then `https://api.typesafe.ai` |
| `model?: string` | Default model; each request may override it |
| `timeout?: number` | Default 30000 ms per HTTP attempt, including reading the body |
| `maxRetries?: number` | Default 3 additional attempts; 0 disables retry |
| `records?: Records` | `createRecords(backend.records)` or a plugin's `beavory.storage.records`; the client registers its `typesafeCalls` record definition on it |
| `headers?: Readonly<Record<string,string>>` | Additional provider headers; API key and JSON content type remain authoritative |
| `metadataSchema?: z.ZodType` | Types `metadata` as the schema input and parses it before every HTTP call, even when left out; the record stores the output |

Base URL is the service root (optionally a proxy path prefix); the client appends
`/v1/systemone`. For example, `https://proxy.example/typesafe` becomes
`https://proxy.example/typesafe/v1/systemone`. Do not include `/v1/systemone` in it.

`generate(request, options?)`:

| Argument | Fields |
| --- | --- |
| `request` | `state`, nonempty `questions`, optional `model`, optional `assets` |
| `options` | `id`, `scope`, `metadata` (the `metadataSchema` input, required unless it accepts `undefined`; otherwise an optional JSON object), `signal: AbortSignal` |

Payload and response follow [TypeSafe's OpenAPI](https://api.typesafe.ai/openapi.json).
No local id, scope, metadata, timeout or retry option is added to its JSON body.
The client has no `initialize()`/`dispose()`, and never closes a provided backend.

## Questions

| Type | Question | Native answer |
| --- | --- | --- |
| `noul` | Optional instructions and true/false criteria | `type`, `noul` |
| `choice` | 1–255 criteria labels; optional instructions | `type`, `choice`, `confidence`, `probabilities` |
| `score` | 1–10 ordered criterion descriptions | `type`, `score`, `confidence`, `legend`, `probabilities` |
| `box` | Optional instructions; image-enabled model/header | `type`, `box: {top,bottom,left,right}`, nullable `confidence` |

Instructions and descriptions can be text, JSON objects or arrays; noul/choice
descriptions and instructions can also be null. Score can be fractional. Mixed
question types share the same state in one request; answers are not sequential
steps. There is no root/global instructions field.

Inline images use `assets: { photo: { type: "image", format: "png", data_base64:
"..." } }`, and require an explicit constructor header
`{ "TypeSafe-Danger-Zone-Images": "true" }`. A reference such as `"photo"` in state
is interpreted by the provider's asset protocol. TypeSafe answers HTTP 400
"Invalid image dimensions." for small images (256 px squares were refused and
512 px accepted in December 2026). File upload/multipart helpers
and image encoding are not implemented in this package. Long context can use
the provider's explicit `TypeSafe-Danger-Zone-Long-Context` header.

## Persist and inspect calls

Install `@beavory/libsql` and `libsql@0.5.29`. The application owns and closes the
native database; backend cleanup leaves it open.

```ts
import { createRecords } from "@beavory/core";
import { TypeSafe, typesafeCalls } from "@beavory/typesafe";
import Database from "libsql";
import { createLibsqlBackend } from "@beavory/libsql";

const database = new Database("./state.db");
try {
  const backend = await createLibsqlBackend({ database });
  const records = createRecords(backend.records);
  const typesafe = new TypeSafe({ model: "jev-latest", records });
  try {
    const scope = { userId: "user-1" };
    const id = crypto.randomUUID(); // optional: omit it to let Beavory generate one
    await typesafe.generate({
      state: { userMessage: "I was charged twice." },
      questions: { billing: { type: "noul", instructions: "Is this about billing?" } },
    }, { id, scope, metadata: { channel: "support", policyVersion: "v2" } });

    console.log(await records.get(typesafeCalls, id, { scope }));
    console.log(await records.list(typesafeCalls, { scope, limit: 20 }));
  } finally {
    await backend.close();
  }
} finally {
  database.close();
}
```

Each logical call writes one record under `typesafe.calls` containing request,
response or serialized error, status (`completed`, `failed`, `cancelled`),
startedAt/endedAt, attemptCount and optional metadata. Retries share the call ID.
Scope and metadata are local; metadata can hold arbitrary tool/thread/session/
stream IDs without creating runtime dependencies. API keys and outgoing headers
are not recorded. Each id must be unique in the namespace; duplicate record IDs
reject rather than overwrite. Locally invalid input is rejected before HTTP and
is not recorded. Raw answers contain probabilities, not an invented explanation.

With `metadataSchema` (a Zod schema; install `zod`), `metadata` is typed as the
schema input and parsed before every request, async schemas included. It is
required unless the schema input accepts `undefined` (an object-level `.default()`
or `.optional()`); a left-out value is still parsed, so defaults apply. The record
stores the schema output, which must be a plain JSON object (an `undefined` output
stores none). A mismatch throws `BeavoryError` `InvalidData` with
`details: { target: "metadata", issues }` (issue paths such as
`ticket: expected string`), and nothing is sent or recorded. Read-back metadata is
plain JSON; parse it with the same schema for the typed output.

Record writes are awaited after provider handling. A failed write never retries
the provider. If the provider succeeded, the original storage error is thrown;
if both failed, an `AggregateError` retains both original errors. A successful
provider call may therefore have occurred even when persistence rejects. There
is no execution-replay or exactly-once guarantee. The client does not add record
IDs to the native response; supply an ID when you need to look it up directly,
or use the paginated namespace/scope history. Without `records`, no calls are
automatically persisted or sent to Logger/OpenTelemetry.

Serialized failures use the shared `ErrorInfo` shape. Read HTTP status, response
body and request ID from `record.data.error.details.status`, `.body` and
`.requestId`. These fields are not duplicated directly under `error`.

## Retry, cancellation and errors

Retries apply to HTTP 408/429/5xx, connection errors and timeouts. Valid
`retry-after-ms`/`Retry-After` delays up to 60 seconds are honored; otherwise
backoff starts at 500 ms and caps at 5 seconds. The total call may exceed timeout
because that limit applies to each attempt. Caller cancellation also stops
backoff. Other 4xx, malformed successful responses, validation and storage errors
are not retried.

`TypeSafeAPIError` exposes `status`, parsed/raw `body` and nullable `requestId`;
its `retryable` is `true` for 408, 429 and 5xx, the statuses the client retries.
`TypeSafeResponseError` preserves the raw invalid response body. Network/timeout,
caller abort reasons and storage errors retain their original exceptions (core
`errorInfo` reports a network failure, such as `ECONNRESET`, and the per-attempt
timeout's `TimeoutError` as `retryable`);
configuration errors use `BeavoryError`. Unknown provider behavior is not converted
to a fabricated answer. Inspect native responses and errors rather than assuming
every call yields a usable decision.

Both TypeSafe error classes extend `BeavoryError` with source `provider` and inherit
`.isInstance(value: unknown)`. `TypeSafeAPIError.isInstance(error)` narrows to its
HTTP fields; `BeavoryError.isInstance(error)` recognizes either subclass. Checking
the shared base does not imply a core-origin failure. No errorId or name-based
matching is involved. See the [error guide](../../examples/guide/reference/errors.md).
