---
title: HTTP API
description: Every route of the Beavory server by resource, with verbs, success statuses, query parameters and the error envelope.
---

# HTTP API

Routes served by `@beavory/server`. Set up hosting in [Serve agents over HTTP](../docs/server/index.md) and call them with the [client](../docs/client/index.md). The live OpenAPI 3.1 document is served at `GET /openapi.json` (configurable with `openapiPath`, which must be outside `/api`). All routes live under the optional `prefix` and `/api`.

Request and response bodies are JSON. Every `POST`, `PUT` and `PATCH` must send `content-type: application/json` (parameters such as `charset` are allowed, and so is any `application/*+json` type), even when the route takes no body; any other type, or none, answers 415 `UnsupportedMediaType` before authentication. Sessions, threads and records exist only for agents registered through a Controller; otherwise they answer 404 `SessionsNotSupported`. When `auth` is configured, every route below requires it; see [Authenticate server requests](../docs/server/auth.md).

## Agents

| Verb | Path | Success | Notes |
| --- | --- | --- | --- |
| GET | `/api/agents` | 200 | Agent descriptors `{ id, model, instructions, limits, contextJsonSchema, links }`. `contextJsonSchema` is the JSON Schema of the `context` the Agent takes, `null` without a `contextSchema`; `links.sessions` appears only for agents with a Controller. |
| GET | `/api/agents/:agentId` | 200 | One descriptor. |
| GET | `/api/agents/:agentId/tools` | 200 | `{ name, description, inputJsonSchema, outputJsonSchema?, progressJsonSchema?, contextJsonSchema?, payloadJsonSchema?, responseJsonSchema }` per tool; the optional schemas appear only when the tool declares them, and `responseJsonSchema` is `{}` for a tool that takes no response. |
| GET | `/api/agents/:agentId/plugins` | 200 | The plugins of the Agent's Controller: `{ id, version, attached, tools, hooks, capabilities }` each, with `tools` as above, `hooks` as `{ event, kind }` and `capabilities` as `{ kind, id }`. Attached ones first, in the order their hooks run. 404 `SessionsNotSupported` without a Controller. |
| POST | `/api/agents/:agentId/plugins/:pluginId/detach` | 204 | Takes the plugin off for every caller, from the next run, until it is attached again or the server restarts. 403 `Forbidden` unless [`managePlugins`](server.md#constructor) allows it. 204 also when it is off already. |
| POST | `/api/agents/:agentId/plugins/:pluginId/attach` | 204 | Puts back a plugin that `detach` took off, after the others. |
| POST | `/api/agents/:agentId/generate` | 200 | Body `{ input, options? }`, `{ resume, options? }` or `{ recover, options? }`. Returns the outcome. |
| POST | `/api/agents/:agentId/stream` | 200 SSE | Same bodies as `generate`. Headers `beavory-stream-id` and `beavory-thread-id` name the execution before the first event. |
| POST | `/api/agents/:agentId/signals` | 204 | Body `{ content, streamId?, threadId?, scope?, persist?, tagName?, attributes?, metadata? }`. |
| POST | `/api/agents/:agentId/streams/:streamId/abort` | 204 | Body `{ reason?, scope? }`. `scope` filters the stream like `signals`. A run that is registered but not admitted yet is cancelled once admitted. Answers once the cancellation is stored, or, while one of the execution's awaited hooks is running, once the cancel is accepted, as [`agent.abort()`](agent.md#abort) resolves in core. 404 `StreamNotFound` until its request reaches the runtime and for an unknown stream, another Agent's or a Session's. A stored execution of this Agent is cancelled too, such as one that ended `interrupted` or waits since before a restart; 409 `OwnerActive` while another process runs it, 409 `AlreadyTerminal` for one that already ended, as for a graph run. Only an execution a Controller stored answers 409 once ended; a standalone Agent keeps nothing after an execution ends, so its ended streams answer 404. If that run then fails admission, the abort answers 204 and the run's own request answers the error. |
| POST | `/api/agents/:agentId/calls/:callId/abort` | 204 | Body `{ reason?, scope? }`. Aborts the `signal` of one running `generate` or `stream` call; see [Abort one call](#abort-one-call). |

`generate` and `stream` take exactly one of `input` (text, a message or messages), `resume` or `recover`, the same three inputs as `agent.generate()`:

- `resume` is `{ interrupt: { id, threadId }, value }` and answers a pending interrupt.
- `recover` is `{ threadId, streamId }` and continues an unfinished execution or retries a failed one. Only an Agent registered through a Controller can recover; otherwise it answers 409 `RecoveryUnsupported`.

`options` accepts `id`, `model` (a model id or `{ providerId, modelId, connectionId? }`), `modelOptions`, `scope`, `context`, `limits`, `disabledTools` (an array of tool names) and `outputJsonSchema`. `outputJsonSchema` is a JSON Schema object that the server converts with Zod and runs as core's `outputSchema`; the outcome's `output` holds the parsed answer. `@beavory/client` sends a call's Zod `outputSchema` as this field. It may use only the structured-output subset (`type`, `properties`, `required`, `additionalProperties`, `items`, nullable `anyOf` with only `description`/`title` beside it, value sets: an `enum` of 1 to 1000 JSON scalars or an `anyOf` of 1 to 1000 `{ "const": scalar }` branches, each checked as one membership test, `const`, string, number and array bounds, `format`, `description`, `title`, `$ref` to `#/$defs/<name>`, and at the root `$defs` and the draft 2020-12 `$schema`). Any other keyword, a wrong value shape, more than 65536 bytes or 32 levels once its `$ref`s are expanded, a `$ref` cycle, a property, `$defs` or `required` name `__proto__`, a `const` beside an `enum`, or a `type` that a value beside it does not match answers 400 `InvalidRequest` before any model call; see [Structured output: over HTTP and the client](../docs/agents/structured-output.md#over-http-and-the-client). For example:

```json
{
  "input": "The export button does nothing.",
  "options": {
    "outputJsonSchema": {
      "type": "object",
      "properties": { "category": { "type": "string", "enum": ["bug", "question", "feature"] }, "assignee": { "type": ["string", "null"] } },
      "required": ["category", "assignee"],
      "additionalProperties": false
    }
  }
}
```

`id` names a new execution only, so a `resume` or `recover` with `id` answers 400. On a continuation, `scope` filters the Thread like abort. A continuation that core rejects before it starts, such as an unknown interrupt or a recover of a completed execution, answers its error status instead of opening the SSE stream.

`stream` sends the ids percent-encoded (`encodeURIComponent`), so any id fits in a header. For new input `beavory-stream-id` is `options.id`, or the id the server generated; for a continuation both come from its first event, so a `resume` names the interrupt's stream and a `recover` its target. A browser on another origin reads them only if your CORS setup exposes them (`Access-Control-Expose-Headers`).

`signals` takes exactly one of `streamId` or `threadId`; `scope` filters the target like abort, and with `auth` it must agree with the authenticated scope.

### Abort one call

An abort by stream or run id ends the execution, also one that waits for a person. A timeout of one HTTP call should not do that. For it, send a `callId` beside `input`, `resume` or `recover`, with `generate`, `run` or `stream`:

```json
{ "input": "Summarize this report.", "callId": "5f0c2f5e-8a55-4f0a-9d0e-0c7f1f3f3b1e" }
```

Then `POST /api/agents/:agentId/calls/:callId/abort` or `POST /api/graphs/:graphId/calls/:callId/abort` acts as aborting the `signal` of that call in core:

- A running execution or run is cancelled with `reason`, and the call answers its `cancelled` outcome.
- A question that is stored, or being stored, stays: the call answers `suspended`.
- A `resume` or `recover` that has not started is refused with 409 `Cancelled`, and what it would have continued stays as it was. So is a `generate` whose execution is not admitted yet; a new `stream` or graph run starts and ends `cancelled`.

The route answers 204 once the call's signal is aborted, without waiting for the end; the call itself answers that. It answers 404 `NotFound` when no such call runs in this server process and `scope`: its request has not arrived, it has ended, or another process serves it. `callId` is a string you choose, new for each call; one that a running call of the same Agent or graph uses answers 409 `RegistrationConflict`. `@beavory/client` does all this for a call's `signal`.

## Sessions

| Verb | Path | Success | Notes |
| --- | --- | --- | --- |
| POST | `/api/agents/:agentId/sessions` | 201 | Body `{ id?, scope?, metadata?, model?, threadId? }`. `model` is a model id or `{ providerId, modelId, connectionId? }`, as in core `createSession()`. |
| GET | `/api/agents/:agentId/sessions` | 200 | Page. Query `scope`, `limit`, `cursor`. |
| GET | `.../sessions/:sessionId` | 200 | Session descriptor. Query `scope`, as on every Session and Thread read. |
| POST | `.../sessions/:sessionId/dispose` | 204 | |
| POST | `.../sessions/:sessionId/follow-up` | 202 | Body `{ input, options? }`. Queues input and answers `{ streamId, threadId }`, the id its execution will have; 429 `InputQueueFull` when the queue is full. |
| POST | `.../sessions/:sessionId/resume` | 202 | Body `{ interrupt: { id }, value, options? }`. Answers `{ streamId, threadId }`. |
| POST | `.../sessions/:sessionId/recover` | 202 | Body `{ streamId, options? }`. Answers `{ streamId, threadId }`. Also retries a failed execution that is still the Thread's latest work; otherwise 409 `InvalidTransition`, and 409 `AlreadyTerminal` for one that completed, stopped or was cancelled. |
| POST | `.../sessions/:sessionId/signals` | 204 | Body `{ content, persist?, tagName?, attributes?, metadata? }`. Signals the selected Thread like `session.sendSignal()`; 409 `ThreadNotSelected` without one. |
| POST | `.../sessions/:sessionId/abort` | 204 | Body `{ reason?, streamId? }`. Without `streamId`, aborts the Session like `session.abort()`: the running execution is cancelled and the queue dropped. With the `streamId` of a `follow-up`, `resume` or `recover` receipt, aborts that call's signal as in core: a queued input is discarded, a running execution cancelled, and the rest of the queue stays; it answers 404 `StreamNotFound` once that execution ended or for a call made outside HTTP. Both answer once the cancelled outcome is stored; without `streamId`, an abort that arrives while one of the execution's awaited hooks is running answers once the cancel is accepted, as [`session.abort()`](session.md#abort) resolves in core. Both answer the error when the cancellation could not be stored, and 400 `InvalidData` for a `reason` that cannot be stored. |
| GET | `.../sessions/:sessionId/queue` | 200 | `{ count, isEmpty }` for the follow-up queue. Query `scope`. |
| GET | `.../sessions/:sessionId/model` | 200 | Current model. Query `scope`. |
| GET | `.../sessions/:sessionId/models` | 200 | Selectable models. Query `scope`. |
| PUT | `.../sessions/:sessionId/model` | 204 | Body `{ model, modelOptions? }`. `model` is a model id or `{ providerId, modelId, connectionId? }`, read like `session.model.switch()`; `modelOptions` apply over the model's defaults. |
| PUT | `.../sessions/:sessionId/model/effort` | 204 | Body `{ level }`. |
| GET | `.../sessions/:sessionId/state` | 200 | Current runtime state. Query `scope`. |
| GET | `.../sessions/:sessionId/state/stream` | 200 SSE | `state.changed` snapshots. Query `scope`. Header `beavory-thread-id` names the selected Thread, when there is one. Disconnecting detaches the viewer and does not abort execution. |

Paths marked `...` start with `/api/agents/:agentId`. A Session read's `scope` filters the Session like `getSession(id, { scope })` and the Session list: a Session outside it answers 404, and with `auth` a scope that conflicts with the authenticated one answers 403. Session `options` accepts `model`, `modelOptions`, `context`, `limits` and `outputJsonSchema`; the Session owns the execution id and scope.

Open `state/stream` before sending input: `follow-up` answers with a receipt, and the answer arrives as state. Reconnecting the stream never resubmits input. Persisted unfinished work continues only through an explicit `resume` or `recover`.

## Threads

All paths start with `/api/agents/:agentId/sessions/:sessionId`. Every GET also takes query `scope`, which filters the Session like the [Session reads](#sessions).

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

`:namespace` must be registered with a [`defineRecord`](plugin.md#storagerecords) definition, in the Controller's `records` option or by a plugin; any other namespace answers 404 `NotFound` on every records route. `data` is parsed with the definition's schema: a mismatch answers 400 `InvalidData`, and the stored record holds the parsed output (defaults filled in). A stored row that no longer matches its schema (written by an older schema or straight through the backend) is a server-side problem, not a client error: the list and get routes answer 500, and the server logs the `InvalidData` error.

## Graphs

Registered with `new Beavory({ graphs: [graph] })`. Checkpoints stay on the server: no response or event contains one.

| Verb | Path | Success | Notes |
| --- | --- | --- | --- |
| GET | `/api/graphs` | 200 | Each graph's `id`, `nodes`, `mermaid`, `inputJsonSchema`, `contextJsonSchema` (`null` without a `contextSchema`), `interruptions` and `links.runs`. |
| GET | `/api/graphs/:graphId` | 200 | One graph. |
| POST | `/api/graphs/:graphId/run` | 200 | Body `{ input, options? }` for a new run, `{ resume: { runId, answers }, options? }` to continue a suspended one, or `{ recover: { runId }, options? }` to retry a failed one or continue a crashed one; see below. Answers the run's outcome, without its checkpoint, once it completes, suspends, stops, fails or is cancelled: every status is 200. |
| POST | `/api/graphs/:graphId/stream` | 200 | Same bodies. Header `beavory-run-id` names the run before the first event. SSE: every graph event in order, `event:` named by its `type`; `graph.started` comes first. Disconnecting does not cancel the run. |
| GET | `/api/graphs/:graphId/runs` | 200 | Page, newest created first. Query `status`, `scope`, `limit`, `cursor`. |
| GET | `/api/graphs/:graphId/runs/:runId` | 200 | Query `scope`. |
| GET | `/api/graphs/:graphId/runs/:runId/steps` | 200 | Page in step order. Query `scope`, `limit`, `cursor`. |
| GET | `/api/graphs/:graphId/runs/:runId/agents` | 200 | Page of the Agents its nodes ran with `ctx.signal`, by step and start. Query `scope`, `limit`, `cursor`. |
| POST | `/api/graphs/:graphId/runs/:runId/abort` | 204 | Body `{ reason?, scope? }`. Aborts the signal its nodes get (`ctx.signal`) with `reason`, or `"Cancelled"` without one, as the Agent abort does; waits until the run is stored as `cancelled` with that `reason` and no error, then answers. A `/run` call waiting on that run answers its `cancelled` outcome; a stream ends with `graph.end` whose outcome is `cancelled`. A `suspended` run is cancelled at once, as an Agent abort cancels a waiting execution; a store write that fails is tried once more, and when that fails too the abort answers the error and the run stays `suspended`, or `running` until its lease expires while the store is down. Two aborts of one suspended run both answer 204. An abort that arrives while a `/run` or `/stream` request is still creating or claiming the run waits until the run starts, then cancels it; before a new run is stored it answers 404 `NotFound`. 409 `GraphRunConflict` if the run already ended, as for an ended Agent execution, or runs in another server process. A run whose process crashed is cancelled once its lease expired. |
| POST | `/api/graphs/:graphId/calls/:callId/abort` | 204 | Body `{ reason?, scope? }`. Aborts the `signal` of one running `run` or `stream` call; see [Abort one call](#abort-one-call). |
| DELETE | `/api/graphs/:graphId/runs/:runId` | 204 | Deletes the run and its steps. Query `scope`. A run this server is executing, also one that a resume claims meanwhile, is aborted first, as with `/abort`, and deleted once it has stopped; a `/run` call waiting on it answers the `cancelled` outcome. A run left `running` by another process or a crash is deleted as is; a process still executing it fails at its next step. |

`/run` and `/stream` take exactly one of `input`, `resume` and `recover`:

```json
{ "input": { "topic": "solid-state batteries" }, "options": { "runId": "order-42", "maxSteps": 10, "context": { "tenantId": "acme" } } }
{ "resume": { "runId": "order-42", "answers": [{ "interrupt": { "id": "1:review" }, "value": { "approved": true } }] }, "options": { "maxSteps": 10 } }
{ "recover": { "runId": "order-42" } }
```

- **`options`** holds the graph's call options: `runId` (a new run only), `maxSteps`, `scope` and `context`. Any other field, at the top level or in `options`, answers 400 `InvalidRequest` naming it, so a `runId` or `maxSteps` beside `input` is refused, not ignored.
- **`runId`** names a new run, so a retry with the same `runId` answers 409 `GraphRunConflict` instead of running twice. Without one the server generates it. It must be a URL segment other than `.` and `..`.
- **`maxSteps`** (a positive integer, 25 by default) is the run's step limit: a run that reaches it answers 200 with a `stopped` outcome whose `reason` is `GraphStepLimit`. A resume or recover whose next step is already past it is answered the same way, as an Agent resume past its `maxTurns` stops. An invalid one answers 400 `GraphInvalid`.
- **`context`** is parsed by the graph's `contextSchema` (400 `InvalidData`, `details.target: "context"`) and stored with the run; a graph without a `contextSchema` takes none (400 `InvalidConfiguration`). A resume without `context` reuses the stored one.
- **`resume.answers`** is an array with one `{ interrupt: { id }, value }` per pending interrupt, exactly those fields. An answer its `responseSchema` rejects answers 400 `InvalidData`; an unknown interrupt 404 `InterruptNotFound`; an unknown run 404 `GraphRunNotFound`; a run that is not suspended 409 `GraphRunConflict`.
- **`recover`** is exactly `{ runId }`, and takes the options of a resume. It retries a stored `failed` run from the step that failed, as an Agent recover retries a failed execution, or continues a `running` run whose lease expired, after its last stored step; see [Recover a failed or crashed run](graph.md#recover-a-failed-or-crashed-run). An unknown run answers 404 `GraphRunNotFound`; a run whose lease is still live, or that completed, stopped, was cancelled or is suspended, 409 `GraphRunConflict`. A request still running the run when a recover takes it over answers 409 `GraphRunConflict`, and a stream ends with a `failed` `graph.end` whose error is `GraphRunConflict`, while the run goes on under the recovering writer: read the run (`GET .../runs/:runId`) for its real status.
- **`input`** is graph state, not a continuation: an `input` with a `resume` or `recover` key is refused with 400.
- **Errors before the run starts** keep their status; once `graph.started` is sent, a node failure, the step limit or an abort is the outcome.

The `/run` answer and the outcome of `graph.suspended` and `graph.end` have `graphId`, `runId`, `status` (`completed`, `suspended`, `stopped`, `failed` or `cancelled`), `reason` (as an Agent outcome's: the cancel reason, `GraphStepLimit` when stopped, the error's code when failed, else `null`), `state`, `interrupts`, `error` (a failed run's, as a safe error without its message; `null` otherwise), `startedAt` and `endedAt` (`null` while suspended). `GET .../runs/:runId` answers the stored run instead, with `scope`, `version`, `input`, `context`, `reason`, `error`, `createdAt`, `updatedAt` and `leaseExpiresAt`. `beavory-run-id` is percent-encoded (`encodeURIComponent`); a browser on another origin reads it only if your CORS setup exposes it.

## Evals

Registered with `new Beavory({ agents, evals })`. Routes start with `/api/evals`; without `evals` they answer 404. Reads and deletes take `scope` in the query, writes in the body.

| Verb | Path | Success | Notes |
| --- | --- | --- | --- |
| GET | `/datasets` | 200 | Page, newest first. Query `agentId`, `scope`, `limit`, `cursor`. |
| POST | `/datasets` | 201 | Body `{ id?, agentId, description?, scorers?, scope? }`. |
| GET | `/datasets/:datasetId` | 200 | |
| PATCH | `/datasets/:datasetId` | 200 | Body `{ description?, scorers?, scope? }`. |
| DELETE | `/datasets/:datasetId` | 204 | Deletes its cases too. 409 `EvalConflict` while it has experiments. |
| GET | `/datasets/:datasetId/cases` | 200 | Page, oldest first, at most 20 cases. |
| POST | `/datasets/:datasetId/cases` | 201 | Body `{ id?, input, context?, toolResults?, approvals?, expected?, metadata?, scope? }`. |
| POST | `/datasets/:datasetId/cases/from-run` | 201 | Body `{ streamId, scope? }`. |
| GET | `/datasets/:datasetId/experiments` | 200 | Page, newest first. |
| POST | `/datasets/:datasetId/experiments` | 201 | Body `{ model?, modelOptions?, instructions?, repeat?, concurrency?, scope? }`. Starts an experiment and answers at once with it `running`. |
| GET | `/cases/:caseId` | 200 | |
| PATCH | `/cases/:caseId` | 200 | Body: the fields to change, `scope?`. |
| DELETE | `/cases/:caseId` | 204 | |
| GET | `/scorers` | 200 | An array of the scorers that datasets may name: `{ id, min, judge }`. |
| GET | `/experiments/:experimentId` | 200 | Read it until its `status` is no longer `running`. |
| DELETE | `/experiments/:experimentId` | 204 | Deletes its results too. |
| GET | `/experiments/:experimentId/results` | 200 | Page, oldest first, at most 20 results. Query `status`. |
| GET | `/experiments/:experimentId/compare` | 200 | Query `baselineId`: the experiment to compare with. |
| POST | `/experiments/:experimentId/answer` | 200 | Body `{ resultId, answers, model?, concurrency?, scope? }`. Answers with the running experiment. |
| POST | `/experiments/:experimentId/continue` | 200 | Body `{ model?, concurrency?, scope? }`. Answers with the running experiment. |
| POST | `/experiments/:experimentId/cancel` | 200 | Body `{ scope? }`. Answers with the cancelled experiment. |
| GET | `/scores` | 200 | Scores of real runs and feedback. Page, newest run first. Query `agentId` (required), `scorer` (empty for feedback only), `passed` (`true` or `false`), `streamId`. |
| GET | `/scores/summary` | 200 | An array, per UTC day and scorer. Query `agentId` (required), `since` (30 days ago by default). |
| DELETE | `/scores/:streamId` | 204 | Deletes the scores and the feedback of a run. |
| POST | `/feedback` | 201 | Body `{ streamId, score, comment?, scope? }`. One per run: a second one replaces it. 404 `StreamNotFound` for a run outside the scope. |

The fields are those of the [Evals reference](evals.md). `realTools` is not one of them: no request can make a tool run for real. No route starts a pass of `monitor.run()`. Errors of scorers, stores and real tools have a generic message.

## Conventions

- Pages are `{ items, nextCursor }`. `limit` is 1 to 200. `scope` is a JSON-encoded object in the query string.
- Unknown query parameters and unknown body fields are rejected with 400.
- A JSON body nested more than 200 levels deep is refused with 400.
- Request bodies are limited to 16 MiB (413 `PayloadTooLarge`). The standalone host uses `fastifyOptions.bodyLimit` instead when set, and the Fastify adapter uses the app's own `bodyLimit`.
- IDs of new path-addressed resources must be URL segments other than `.` and `..`. HTTP Agent and graph registration applies the same rule.
- Errors return `{ "error": ErrorInfo }` with the status from [Errors](errors.md#http-status-mapping).
- SSE responses use `text/event-stream`. Each event is `event: <type>`, `data: <JSON>` and `id: <n>`. While a stream is open and idle, the server sends a comment line `: keep-alive` every 15 seconds so proxies keep the connection open. Clients must ignore comment lines (lines that start with `:`), as `EventSource` and `@beavory/client` do.
- An event the server cannot serialize as JSON ends that viewer's stream; other viewers and the run itself continue. Graph progress is checked when a node reports it, so a run whose node passes non-JSON progress ends with a failed `graph.end` (`InvalidData`) instead. A stream that ends without its terminal event (`stream.end` for an Agent, `graph.end` or `graph.suspended` for a graph), because of such an event or a dropped connection, does not mean the work ended, and `@beavory/client` reports it as an ordinary end: read the execution (`GET .../threads/:threadId/streams/:streamId`, named by the `beavory-stream-id` header) or the run (`GET /api/graphs/:graphId/runs/:runId`) to learn its status, rather than sending the input again.
