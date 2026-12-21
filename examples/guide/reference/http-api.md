---
title: HTTP API
description: Every route of the Tessar server by resource, with verbs, success statuses, query parameters and the error envelope.
---

# HTTP API

Routes served by `@tessar/server`. Set up hosting in [Serve agents over HTTP](../docs/server/index.md) and call them with the [client](../docs/client.md). The live OpenAPI 3.1 document is served at `GET /openapi.json` (configurable with `openapiPath`, which must be outside `/api`). All routes live under the optional `prefix` and `/api`.

Request and response bodies are JSON. Every `POST`, `PUT` and `PATCH` must send `content-type: application/json` (parameters such as `charset` are allowed, and so is any `application/*+json` type), even when the route takes no body; any other type, or none, answers 415 `UnsupportedMediaType` before authentication. Sessions, threads and records exist only for agents registered through a Controller; otherwise they answer 404 `SessionsNotSupported`. When `auth` is configured, every route below requires it; see [Authenticate server requests](../docs/server/auth.md).

## Agents

| Verb | Path | Success | Notes |
| --- | --- | --- | --- |
| GET | `/api/agents` | 200 | Agent descriptors `{ id, model, instructions, limits, contextJsonSchema, links }`. `contextJsonSchema` is the JSON Schema of the `context` the Agent takes, `null` without a `contextSchema`; `links.sessions` appears only for agents with a Controller. |
| GET | `/api/agents/:agentId` | 200 | One descriptor. |
| GET | `/api/agents/:agentId/tools` | 200 | `{ name, description, inputJsonSchema, outputJsonSchema?, progressJsonSchema?, contextJsonSchema?, payloadJsonSchema?, responseJsonSchema }` per tool; the optional schemas appear only when the tool declares them, and `responseJsonSchema` is `{}` for a tool that takes no response. |
| POST | `/api/agents/:agentId/generate` | 200 | Body `{ input, options? }`, `{ resume, options? }` or `{ recover, options? }`. Returns the outcome. |
| POST | `/api/agents/:agentId/stream` | 200 SSE | Same bodies as `generate`. Headers `tessar-stream-id` and `tessar-thread-id` name the execution before the first event. |
| POST | `/api/agents/:agentId/signals` | 204 | Body `{ content, streamId?, threadId?, scope?, persist?, tagName?, attributes?, metadata? }`. |
| POST | `/api/agents/:agentId/streams/:streamId/abort` | 204 | Body `{ reason?, scope? }`. `scope` filters the stream like `signals`. A run that is registered but not admitted yet is cancelled once admitted; 404 `StreamNotFound` until its request reaches the runtime. If that run then fails admission, the abort answers 204 and the run's own request answers the error. |

`generate` and `stream` take exactly one of `input` (text, a message or messages), `resume` or `recover`, the same three inputs as `agent.generate()`:

- `resume` is `{ interrupt: { id, threadId }, value }` and answers a pending interrupt.
- `recover` is `{ threadId, streamId }` and continues an unfinished execution or retries a failed one. Only an Agent registered through a Controller can recover; otherwise it answers 409 `RecoveryUnsupported`.

`options` accepts `id`, `model` (a model id or `{ providerId, modelId, connectionId? }`), `modelOptions`, `scope`, `context`, `limits` and `outputJsonSchema`. `outputJsonSchema` is a JSON Schema object that the server converts with Zod and runs as core's `outputSchema`; the outcome's `output` holds the parsed answer. It may use only the structured-output subset (`type`, `properties`, `required`, `additionalProperties`, `items`, nullable `anyOf` with only `description`/`title` beside it, string `enum` of up to 1000 values, `const`, string, number and array bounds, `format`, `description`, `title`, `$ref` to `#/$defs/<name>`, and at the root `$defs` and the draft 2020-12 `$schema`). Any other keyword, a wrong value shape, more than 65536 bytes or 32 levels once its `$ref`s are expanded, or a `$ref` cycle answers 400 `InvalidRequest` before any model call; see [Structured output: over HTTP and the client](../docs/structured-output.md#over-http-and-the-client). `id` names a new execution only, so a `resume` or `recover` with `id` answers 400. On a continuation, `scope` filters the Thread like abort. A continuation that core rejects before it starts, such as an unknown interrupt or a recover of a completed execution, answers its error status instead of opening the SSE stream.

`stream` sends the ids percent-encoded (`encodeURIComponent`), so any id fits in a header. For new input `tessar-stream-id` is `options.id`, or the id the server generated; for a continuation both come from its first event, so a `resume` names the interrupt's stream and a `recover` its target. A browser on another origin reads them only if your CORS setup exposes them (`Access-Control-Expose-Headers`).

`signals` takes exactly one of `streamId` or `threadId`; `scope` filters the target like abort, and with `auth` it must agree with the authenticated scope.

## Sessions

| Verb | Path | Success | Notes |
| --- | --- | --- | --- |
| POST | `/api/agents/:agentId/sessions` | 201 | Body `{ id?, scope?, metadata?, model?, threadId? }`. |
| GET | `/api/agents/:agentId/sessions` | 200 | Page. Query `scope`, `limit`, `cursor`. |
| GET | `.../sessions/:sessionId` | 200 | Session descriptor. |
| POST | `.../sessions/:sessionId/dispose` | 204 | |
| POST | `.../sessions/:sessionId/follow-up` | 202 | Body `{ input, options? }`. Queues input and answers `{ streamId, threadId }`, the id its execution will have; 429 `InputQueueFull` when the queue is full. |
| POST | `.../sessions/:sessionId/resume` | 202 | Body `{ interrupt: { id }, value, options? }`. Answers `{ streamId, threadId }`. |
| POST | `.../sessions/:sessionId/recover` | 202 | Body `{ streamId, options? }`. Answers `{ streamId, threadId }`. Also retries a failed execution that is still the Thread's latest work; otherwise 409 `InvalidTransition`, and 409 `AlreadyTerminal` for one that completed, stopped or was cancelled. |
| POST | `.../sessions/:sessionId/signals` | 204 | Body `{ content, persist?, tagName?, attributes?, metadata? }`. Signals the selected Thread like `session.sendSignal()`; 409 `ThreadNotSelected` without one. |
| POST | `.../sessions/:sessionId/abort` | 204 | Body `{ reason? }`. |
| GET | `.../sessions/:sessionId/queue` | 200 | `{ count, isEmpty }` for the follow-up queue. |
| GET | `.../sessions/:sessionId/model` | 200 | Current model. |
| GET | `.../sessions/:sessionId/models` | 200 | Selectable models. |
| PUT | `.../sessions/:sessionId/model` | 204 | Body `{ model, modelOptions? }`. `model` is a model id or `{ providerId, modelId, connectionId? }`, read like `session.model.switch()`; `modelOptions` apply over the model's defaults. |
| PUT | `.../sessions/:sessionId/model/effort` | 204 | Body `{ level }`. |
| GET | `.../sessions/:sessionId/state` | 200 | Current runtime state. |
| GET | `.../sessions/:sessionId/state/stream` | 200 SSE | `state.changed` snapshots. Header `tessar-thread-id` names the selected Thread, when there is one. Disconnecting detaches the viewer and does not abort execution. |

Paths marked `...` start with `/api/agents/:agentId`. Session `options` accepts `model`, `modelOptions`, `context`, `limits` and `outputJsonSchema`; the Session owns the execution id and scope.

Open `state/stream` before sending input: `follow-up` answers with a receipt, and the answer arrives as state. Reconnecting the stream never resubmits input. Persisted unfinished work continues only through an explicit `resume` or `recover`.

## Threads

All paths start with `/api/agents/:agentId/sessions/:sessionId`.

| Verb | Path | Success | Notes |
| --- | --- | --- | --- |
| POST | `/threads` | 201 | Body `{ id?, title?, messages?, metadata? }`. |
| GET | `/threads` | 200 | Page. Query `limit`, `cursor`. |
| GET | `/threads/:threadId` | 200 | Thread descriptor. |
| PUT | `/thread` | 200 | Switch the selected thread. Body `{ threadId }`. |
| PATCH | `/threads/:threadId` | 204 | Rename. Body `{ title }`. |
| DELETE | `/threads/:threadId` | 204 | Soft delete. `?permanent=true` purges a thread that was already soft-deleted. |
| POST | `/threads/:threadId/fork` | 201 | Body `{ id?, atCheckpointId?, atMessageId?, metadata? }`. |
| GET | `/threads/:threadId/snapshot` | 200 | |
| GET | `/threads/:threadId/history` | 200 | Page. Query `limit`, `cursor`, `atCheckpointId`. |
| GET | `/threads/:threadId/checkpoints` | 200 | Page. |
| GET | `/threads/:threadId/checkpoints/:checkpointId` | 200 | |
| GET | `/threads/:threadId/streams` | 200 | Page. Query `status`, `limit`, `cursor`. |
| GET | `/threads/:threadId/streams/:streamId` | 200 | |
| GET | `/threads/:threadId/turns` | 200 | Page, same query as streams. |
| GET | `/threads/:threadId/model-attempts` | 200 | Page, same query as streams. |
| GET | `/threads/:threadId/tool-executions` | 200 | Page, same query as streams. |
| GET | `/threads/:threadId/interrupts` | 200 | Page, same query as streams. |
| GET | `/threads/:threadId/interrupts/:interruptId` | 200 | |

## Records

| Verb | Path | Success | Notes |
| --- | --- | --- | --- |
| POST | `/api/agents/:agentId/records/:namespace` | 201 | Body `{ id?, scope?, data }`. |
| GET | `/api/agents/:agentId/records/:namespace` | 200 | Page. Query `scope`, `limit`, `cursor`. |
| GET | `/api/agents/:agentId/records/:namespace/:recordId` | 200 | Query `scope`. |

`:namespace` must be registered with a [`defineRecord`](plugin.md#storagerecords) definition, in the Controller's `records` option or by a plugin; any other namespace answers 404 `NotFound` on every records route. `data` is parsed with the definition's schema: a mismatch answers 400 `InvalidData`, and the stored record holds the parsed output (defaults filled in). A stored row that no longer matches its schema (written by an older schema or straight through the backend) is a server-side problem, not a client error: the list and get routes answer 500 with the safe `Runtime request failed` message, and the server logs the `InvalidData` error.

## Graphs

Registered with `new Tessar({ graphs: [{ graph, store }] })`. Checkpoints stay on the server: no response or event contains one.

| Verb | Path | Success | Notes |
| --- | --- | --- | --- |
| GET | `/api/graphs` | 200 | Each graph's `id`, `nodes`, `mermaid`, `inputJsonSchema`, `contextJsonSchema` (`null` without a `contextSchema`), `interruptions` and `links.runs`. |
| GET | `/api/graphs/:graphId` | 200 | One graph. |
| POST | `/api/graphs/:graphId/run` | 200 | Body `{ input, scope?, runId?, maxSteps? }`; an `input` object with a `resume` key answers 400 `InvalidRequest` (resume through `/runs/:runId/resume`). Answers the stored run once it completes, suspends or fails; a failed run is 200 with `status: "failed"`. `runId` names the run, so a retry with the same `runId` answers 409 `GraphRunConflict` instead of running twice. `maxSteps` (a positive integer, 25 by default) is the run's step limit; an invalid one answers 400 `GraphInvalid`. |
| POST | `/api/graphs/:graphId/stream` | 200 | Same body. SSE: every graph event in order, `event:` named by its `type`; `graph.started` (with `runId`) comes first. Disconnecting does not cancel the run. |
| GET | `/api/graphs/:graphId/runs` | 200 | Page, newest first. Query `status`, `scope`, `limit`, `cursor`. |
| GET | `/api/graphs/:graphId/runs/:runId` | 200 | Query `scope`. |
| GET | `/api/graphs/:graphId/runs/:runId/steps` | 200 | Page in step order. Query `scope`, `limit`, `cursor`. |
| POST | `/api/graphs/:graphId/runs/:runId/resume` | 200 | Body `{ answers, scope?, maxSteps? }`, answers keyed by interrupt id. 409 `GraphRunConflict` if the run is not suspended; 409 `GraphStepLimit` if its pending step is already past `maxSteps`. |
| POST | `/api/graphs/:graphId/runs/:runId/resume/stream` | 200 | Same body; SSE like `/stream`. |
| POST | `/api/graphs/:graphId/runs/:runId/abort` | 204 | Body `{ reason?, scope? }`. Aborts the signal its nodes get (`ctx.signal`), waits until the run is stored as `cancelled` with a `Cancelled` error, then answers. A `/run` call waiting on that run answers 409 `Cancelled`; a stream ends with `graph.end` whose outcome is `cancelled`. 409 `GraphRunConflict` if the run is not running, or runs in another server process. |
| DELETE | `/api/graphs/:graphId/runs/:runId` | 204 | Deletes the run and its steps. Query `scope`. A run this server is executing is aborted first, as with `/abort`, and deleted once it has stopped. A run left `running` by another process or a crash is deleted as is; a process still executing it fails at its next step. |

## Conventions

- Pages are `{ items, nextCursor }`. `limit` is 1 to 200. `scope` is a JSON-encoded object in the query string.
- Unknown query parameters and unknown body fields are rejected with 400.
- Request bodies are limited to 16 MiB (413 `PayloadTooLarge`). The standalone host uses `fastifyOptions.bodyLimit` instead when set, and the Fastify adapter uses the app's own `bodyLimit`.
- IDs of new path-addressed resources must be URL segments other than `.` and `..`. HTTP Agent and graph registration applies the same rule.
- Errors return `{ "error": ErrorInfo }` with the status from [Errors](errors.md#http-status-mapping).
- SSE responses use `text/event-stream`.
