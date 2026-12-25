---
title: Client errors
description: "Tell a network problem from an answer of the server, and handle both."
---

# Client errors

A request can fail on the way, or the server can refuse it. The error tells you which.

## Handle errors

A request that the server answers with a non-2xx status throws `BeavoryClientError`:

```ts
import { BeavoryClientError } from "@beavory/client";

try {
  await session.followUp("Continue.");
} catch (error) {
  if (BeavoryClientError.isInstance(error)) {
    console.error(error.status, error.remote?.code ?? error.code, error.message);
  } else {
    throw error; // a network failure or an abort
  }
}
```

- **`status`** is the HTTP status, **`remote`** the server's error object, and **`remote.code`** its error code, such as `SessionsNotSupported`. `code` is the client's own: `HttpError` for any non-2xx answer.
- **`message`** is the server's message for 4xx answers. For 5xx answers the server hides details, so it is `Runtime request failed`. A proxy's HTML error page leaves `remote` undefined and the message `HTTP request failed (<status>)`.
- **Network failures and aborts are not wrapped.** They throw what `fetch` throws, such as a `TypeError` or an `AbortError`.
- **A broken response throws `InvalidResponse`**: a body that is not JSON, a stream that is not `text/event-stream`, an event the client cannot read, or one SSE event larger than 64 Mi characters, which ends the stream.

What to do depends on the status:

| Status | Typical codes | What to do |
| --- | --- | --- |
| 400 | `InvalidRequest` | Fix the request. The message names the field. |
| 401 | `Unauthorized` | Refresh the token or log in again. |
| 403 | `Forbidden` | The server's policy denied it. Do not retry. |
| 404 | `NotFound`, `SessionsNotSupported` | The ID is wrong, belongs to another user, or the Agent has no Controller. |
| 409 | `ThreadNotSelected`, `SessionBusy`, `ThreadBusy` | The Session is not in a state for this. Read its state, then act. |
| 429 | `InputQueueFull` | Too much input is waiting. Wait for the queue to drain. |
| 502, 503 | `StorageUnavailable`, `Disposed`, a provider error outside a run | Storage, the server or a provider call made outside a run is unavailable. Retry later. A provider failure inside a run is a `failed` outcome, not an error status. |

The client never retries. After a failed request, read the state, the queue (`session.queue.count()`) or the history before you send input again, so the same message is not queued twice. A request that succeeds can still carry a failed run: check `status` and `error` in the outcome or the state. The full mapping of codes to statuses is in [Errors](../../reference/errors.md#http-status-mapping).
