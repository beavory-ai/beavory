---
title: Errors and configuration
description: "Handle failed calls, and set timeouts and the endpoint."
---

# Errors and configuration

TypeSafe is a remote service. Decide what your code does when it does not answer.

## Handle failures

The client retries timeouts, connection errors, and HTTP 408, 429 and 5xx responses, up to 3 more times by default. It waits as long as a `Retry-After` or `retry-after-ms` header says, up to 60 seconds; otherwise it waits 500 ms, then doubles the wait up to 5 seconds. Other errors are thrown at once:

```ts
import { TypeSafe, TypeSafeAPIError, TypeSafeResponseError } from "@beavory/typesafe";

const typesafe = new TypeSafe({ model: "jev-latest" });
const CALL_TIMEOUT_MS = 10_000;

try {
  await typesafe.generate(
    { state: "Hello", questions: { greeting: { type: "noul" } } },
    { signal: AbortSignal.timeout(CALL_TIMEOUT_MS) },
  );
} catch (error) {
  if (TypeSafeAPIError.isInstance(error)) console.error(error.status, error.body, error.requestId);
  else if (TypeSafeResponseError.isInstance(error)) console.error("Invalid response:", error.body);
  else throw error;
}
```

| Error | When |
| --- | --- |
| `TypeSafeAPIError` | An error status, after any retries. Has `status`, the parsed `body` and `requestId`. |
| `TypeSafeResponseError` | A success status with a body that is not a valid answer, such as a `choice` outside your `criteria`. Has the raw `body`. |
| `BeavoryError` with code `InvalidConfiguration` | Invalid options, request or questions, before anything is sent |
| `BeavoryError` with code `InvalidData` | `metadata` that does not match your `metadataSchema`, before anything is sent |
| Your abort reason, network and timeout errors | Thrown unchanged |

- `timeout` (default 30 seconds) applies to each attempt, so a call with retries can take longer. Pass a `signal` to put a limit on the whole call; it also stops a retry wait.
- `maxRetries: 0` turns retries off.

## Configure the client

```ts
import { TypeSafe } from "@beavory/typesafe";

const typesafe = new TypeSafe({
  apiKey: process.env.TYPESAFE_KEY_FOR_SUPPORT!,
  baseURL: "https://proxy.example.com/typesafe",
  model: "jev-latest",
  timeout: 15_000,
  maxRetries: 2,
  headers: { "TypeSafe-Danger-Zone-Long-Context": "true" },
});
```

- `apiKey` defaults to `TYPESAFE_API_KEY`. Without either, the constructor throws `InvalidConfiguration`.
- `baseURL` defaults to `TYPESAFE_BASE_URL`, then `https://api.typesafe.ai`. It is the service root, which may include a proxy path; the client adds `/v1/systemone`.
- `model` is the default. A request's own `model` overrides it for that call. The client never picks a model for you: with neither, `generate()` throws.
- `headers` are sent with every request. They cannot replace the API key or the JSON content type.
- `state` and `questions` are not constructor options. The client has no setup or cleanup, and never closes a backend you pass as `records`.
