---
title: Errors
description: BeavoryError, ErrorInfo, error sources, instance checks and the codes the HTTP server maps to status codes.
---

# Errors

Beavory's own errors extend `BeavoryError`. Failures in events and storage are plain `ErrorInfo` data.

## Check an error

`BeavoryError.isInstance(value)` checks the actual class and narrows to the class it was called on. Check specific classes before the shared parent.

```ts
import { BeavoryError } from "@beavory/core";
import { TypeSafeAPIError, TypeSafeResponseError } from "@beavory/typesafe";
import { BeavoryRagError } from "@beavory/rag";

function handle(error: unknown): void {
  if (TypeSafeAPIError.isInstance(error)) {
    console.error(error.status, error.body, error.requestId);
  } else if (TypeSafeResponseError.isInstance(error)) {
    console.error(error.body);
  } else if (BeavoryRagError.isInstance(error)) {
    console.error(error.code, error.source, error.details);
  } else if (BeavoryError.isInstance(error)) {
    console.error(error.source, error.code, error.message, error.details);
  } else if (error instanceof Error) {
    console.error(error.stack);
  }
}
```

The guard returns false for null, primitives, JSON data and a class loaded from another copy of the package. External SDK exceptions keep their native classes where they are thrown, such as a direct call to a model adapter.

An execution does not throw its failures: `agent.generate()` resolves with `status: "failed"` and the failure as `result.error`, an `ErrorInfo`, including when the model provider fails (its `source` is `"provider"` and its `name` is the SDK's class name, such as `RateLimitError`). `generate()` rejects only when nothing ran or the outcome couldn't be recorded, for example an invalid option, an already aborted `signal` (`Cancelled`) or `StorageUnavailable`; pass those to a function like `handle()`.

`InvalidData` means developer data failed its schema or the JSON rules. `details.target` names what failed: `"context"`, `"toolOutput"`, `"progress"`, `"payload"`, `"response"`, `"output"`, `"state"` (a [plugin state](plugin.md#plugin-state) value, with `details.namespace`, or a graph run's state), `"record"` (an [independent record](plugin.md#storagerecords), with `details.namespace`, and `details.id` when a stored row no longer matches; or execution records in a commit batch, without `details.namespace`, whose issues name `records.<index>.id` for a repeated kind and id or `records.<index>.data` for unstorable text), `"input"` (a [graph](graph.md)'s run input, or a RAG vector store's text, source value or query holding unstorable text or an oversized filter token, with `details.index` on insert), `"update"` (a graph node's update, with `details.node`) or `"metadata"` (a RAG vector store's [`metadataSchema`](rag.md#built-in-stores), with `details.index`, or a Thread's metadata holding unstorable text), and `details.issues` lists paths and expectations, never the received values. A [`GraphStore`](graph.md#graphstore) write of a run's `input`, `context`, `state`, a node's `update` or an interrupt `payload` (with `details.interruptId`) that is not JSON or holds U+0000 or a lone surrogate fails with that target and the fixed issue `value: expected JSON data` or `value: expected text without U+0000 or lone surrogates`. `"output"` is a call's [`outputSchema`](agent.md#agentcalloptions): the final assistant text was not JSON (`details.issues` `["answer: expected JSON text"]`) or did not match the schema, and no repair turn (`limits.outputRetries`) was left; its `details.issues` lists the first 20 issues and then `"…and N more"`; a listed enum or literal issue reads `expected one of` up to 10 allowed values, each cut to 32 characters, then `…` when there are more. It does not reject: the execution ends `"failed"` with it as `result.error`, and the messages stay in the Thread.

`generate()` and `stream()` with `{ recover }` on an Agent without a [Controller](controller.md) throw `RecoveryUnsupported`: recovery reads the execution back from storage, which a standalone Agent does not keep.

`recover` rejects with `AlreadyTerminal` for an execution that completed, stopped or was cancelled, and for one that failed because its answer did not match the `outputSchema` (`InvalidData`, `details.target` `"output"`). Any other `"failed"` one can be [retried](../docs/agents/errors-and-retries.md#retry-a-failed-execution); that rejects with `InvalidTransition` once other work ran on the Thread, and with `ResumeIncompatible` when the failure's last saved step cannot be continued.

`RegistrationConflict` also covers Thread IDs: creating or forking a Thread whose ID exists, or racing another create of the same ID, throws it with the storage error, if any, as `cause`; see [Thread](thread.md).

## Define your own

```ts
import { BeavoryError } from "@beavory/core";

class PermissionFailure extends BeavoryError {
  readonly name = "PermissionFailure";
  constructor(readonly permission: string, cause?: unknown) {
    super("PermissionDenied", "Permission was denied", {
      source: "plugin",
      details: { permission },
      cause,
    });
  }
}
```

`new BeavoryError(code, message, options?)` takes `source`, `details`, `cause` and `retryable` in `options`. `retryable` (default `false`) says whether a later attempt may succeed; it is the error's `retryable` property and its `ErrorInfo.retryable`. Implement `isInstance` only on the base class; subclasses inherit it.

## Sources

`source` identifies where a failure came from, independent of inheritance: `beavory` (default), `provider`, `plugin`, `tool`, `storage` or `application`.

## ErrorInfo

`errorInfo(error, origin?)` and `error.toJSON()` return JSON-safe failure data used in events and storage. `errorInfo` accepts any thrown value and never throws: a property that throws when read, as on a revoked `Proxy` or a throwing getter, counts as missing, and a value that cannot be turned into text has an empty `message`.

| Field | Type |
| --- | --- |
| `source` | one of the sources above |
| `name`, `code`, `message` | `string` |
| `retryable` | `boolean` |
| `details` | `Record<string, unknown>`, optional |
| `providerId`, `modelId`, `pluginId`, `eventId`, `toolName`, `backendId` | optional origin fields |

`retryable` is the error's own value: a `BeavoryError`'s `retryable`, or an own boolean `retryable` property on another error. Without one, it is `true` for a network failure or timeout: the error, or an error up to 16 levels deep in its `cause` chain, is named `TimeoutError` or has one of the Node.js network codes `EAI_AGAIN`, `ECONNABORTED`, `ECONNREFUSED`, `ECONNRESET`, `EHOSTUNREACH`, `ENETDOWN`, `ENETUNREACH`, `ENOTFOUND`, `EPIPE`, `ETIMEDOUT`, `UND_ERR_BODY_TIMEOUT`, `UND_ERR_CONNECT_TIMEOUT`, `UND_ERR_HEADERS_TIMEOUT` or `UND_ERR_SOCKET`, unless an error before it in the chain is an `AbortError`. A `cause` that throws when read ends the chain as no network failure. Node's `fetch` rejects with a `TypeError` whose `cause` holds the code, and SDKs such as OpenAI's wrap that error again. This is the same rule a tool's `retry` uses. It is also `true` when the error has a numeric HTTP `status` of 408, 429 or 500 and above, as OpenAI SDK errors do; it is `false` otherwise. Beavory's own HTTP provider errors (`TypeSafeAPIError`, `RerankFailed` and RAG `SourceReadFailed`) set `retryable` from their status by the same rule; when their request fails without a response, TypeSafe, the OpenAI reranker and the RAG URL source reject with `fetch`'s own error, so a network failure is retryable there too. Over HTTP the server sends it unchanged, and `@beavory/client` keeps it.

An `ErrorInfo` is data, not a class instance. `errorFromInfo(info)` returns the original exception while its in-process reference exists; serialized data cannot recreate a provider's class. `stack` and `cause` are not serialized. Storage cannot keep U+0000 or a lone UTF-16 surrogate, so `errorInfo` replaces them with U+FFFD in `name`, `code`, `message` and the strings of `details`: an error whose message holds them still ends its execution, and a tool's error still reaches the model.

## Server error codes

`@beavory/server` throws `BeavoryServerError` with these codes:

| Code | Meaning |
| --- | --- |
| `AgentNotFound` | No agent with that id is registered. |
| `ControllerNotFound` | No Controller with that id is registered. |
| `GraphNotFound` | No graph with that id is registered. |
| `SessionsNotSupported` | The agent has no Controller, so sessions, threads, records and plugins are unavailable. |
| `Unauthorized`, `Forbidden` | The auth provider or `authorize` callback rejected the request. |
| `InvalidAuthResult` | An auth provider returned an unusable result. |
| `InvalidRequest` | The request body, a query parameter or a route parameter is invalid. |
| `NotFound` | No route or record matches the request. |
| `PayloadTooLarge`, `UnsupportedMediaType` | The request body is too large or not JSON. See the table below. |
| `GraphRunConflict` | A graph run abort targets a run that already ended, or that another server process executes. |
| `Cancelled` | A call whose `signal` was already aborted when it started. A cancelled graph run records its reason in `reason`, not as an error. |
| `InvalidConfiguration` | Invalid options passed to the server API. |
| `Disposed` | The runtime has shut down, or a storage backend, graph store or vector store was closed. |
| `AlreadyListening` | `beavory.listen()` was called a second time on the same runtime. |

## HTTP status mapping

The server converts any thrown error into `{ "error": ErrorInfo }`. `POST /api/agents/:agentId/generate` answers 200 with the outcome for a `"failed"`, `"cancelled"` or `"interrupted"` execution, provider failures included; it uses the mapping below only when `generate()` rejects. Like every error the server sends, the outcome's `error` keeps `source`, `name`, `code`, `retryable`, origin fields and safe `details` such as `status`, and its `message` is the original one; with [`exposeErrors: false`](server.md#constructor) it is the generic `Runtime request failed`. Errors with source `provider` give 502 and source `storage` give 503. For a `BeavoryError` with source `beavory`, the status comes from `code` using the table below; an unknown code, or any other error, gives 500. With `exposeErrors: false` the message of a 5xx response is replaced with the generic one.

| Status | Codes |
| --- | --- |
| 400 | `InvalidRequest`, `InvalidConfiguration`, `InvalidCursor`, `InvalidData`, `InvalidEvent`, `InvalidMessage`, `InvalidUsage`, `SchemaIncompatible`, `UnknownTool`, `UnsupportedBoundary`, `UnsupportedModelSelection`, `UnsupportedOption`, `GraphInvalid` |
| 401 | `Unauthorized` |
| 403 | `Forbidden` |
| 404 | `NotFound`, `AgentNotFound`, `ControllerNotFound`, `GraphNotFound`, `SessionsNotSupported`, `CheckpointNotFound`, `InterruptNotFound`, `StreamNotFound`, `ThreadNotFound`, `GraphRunNotFound`, `EvalDatasetNotFound`, `EvalCaseNotFound`, `EvalExperimentNotFound`, `EvalResultNotFound` |
| 409 | `CommitConflict`, `AgentAlreadyBound`, `AlreadyResumed`, `AlreadyTerminal`, `Cancelled`, `ConsumerAlreadyAttached`, `InvalidTransition`, `ModelContextIncompatible`, `OperationDenied`, `OwnerActive`, `OwnershipLost`, `PluginStateIncompatible`, `RecoveryRequired`, `RegistrationConflict`, `ResumeIncompatible`, `SessionAgentMismatch`, `SessionBusy`, `StreamLimit`, `ThreadBusy`, `ThreadNotDeleted`, `ThreadNotSelected`, `ThreadReferenced`, `ThreadScopeMismatch`, `UnsafeForkPoint`, `GraphRunConflict`, `EffectKeyConflict`, `RecoveryUnsupported`, `EvalConflict`, `EvalChanged` |
| 413 | `PayloadTooLarge` (body over 16 MiB on Beavory routes; the Fastify adapter uses your app's `bodyLimit`) |
| 415 | `UnsupportedMediaType` (a `POST`, `PUT` or `PATCH` without a JSON `content-type`) |
| 429 | `InputQueueFull` |
| 500 | `AdmissionFailed`, `InvalidHookResult`, `InvalidToolResult` (developer errors: a hook returned an invalid result, a tool returned no result or text that cannot be stored, or an engine invariant broke). A result that fails `outputSchema` is `InvalidData` (`target: "toolOutput"`, 400) |
| 502 | `InvalidModelStream` (a provider adapter yielded an invalid part sequence) |
| 503 | `ControllerNotReady`, `Disposed`, `MissingModel`, `MissingProvider`, `StorageUnavailable` |

A denied operation gate (`deny` from a `*.before-*` hook) surfaces as `OperationDenied` (409).

`RecoveryUnsupported` is 409 because the request is valid but the Agent is not registered through a Controller, so it keeps no execution to recover. Codes outside the table give 500, among them codes of other packages and plugins that are not in the table, such as those of `@beavory/rag`, the sandbox or the workspace plugin, unless their `source` is `provider` (502) or `storage` (503).
