---
title: Client API
description: The TypeScript API of @beavory/client — BeavoryClient and its Agent, Session, Thread and graph handles, SSE streams, errors and exported types.
---

# Client API

`@beavory/client` is a typed HTTP and SSE client for a Beavory server, for browsers and Node.js. Its only dependency is a `zod` peer for `outputSchema`, never imported at run time, and it returns plain JSON values, never core instances. Each method calls one route of the [HTTP API](http-api.md). For a walkthrough, see the [Client](../docs/client/index.md) guide.

## Usage example

```ts
import { BeavoryClient } from "@beavory/client";

const client = new BeavoryClient({
  baseURL: "http://127.0.0.1:4117",
  headers: { Authorization: `Bearer ${process.env.BEAVORY_TOKEN}` },
});

const agents = await client.listAgents();
const agent = client.getAgent(agents[0]!.id);
const result = await agent.generate("Say hello.");
console.log(result.status, result.text);

const session = await agent.sessions.create();
await session.thread.create({ title: "Support" });
const stop = new AbortController();
const events = await session.state.stream({ signal: stop.signal });
const receipt = await session.followUp("Hello");
console.log(receipt.threadId);
for await (const event of events) {
  if (event.payload.state.status === "completed") break;
}

const run = await client.getGraph("review").run({ text: "Refund order 42" });
console.log(run.status);
```

## Conventions

- **Handles.** `getAgent()`, `getGraph()`, `sessions.get()`, `thread.get()` and `runs.get()` build a handle without a request. They throw `InvalidConfiguration` for an empty ID, `.` or `..`. Every handle has a readonly `id`.
- **Cancellation.** Every method takes `signal` in its last argument, as `RequestOptions` or an options type that extends it. On `agent.generate()` and `agent.stream()` aborting it also aborts the run on the server, and on a Session's `followUp()`, `resume()` and `recover()` the call's execution; see [Cancellation](#cancellation) and [Sessions](#sessionclient).
- **Results.** A 204 response resolves to `undefined`. Pages are `Page<T>`: `{ items, nextCursor }`; pass `nextCursor` back as `cursor`.
- **Queries.** Object values such as `scope` are sent as JSON in the query string. `undefined` options are left out.
- **No retries.** The client never retries or replays a request.

## BeavoryClient

### Constructor

```ts
new BeavoryClient(options: BeavoryClientOptions)
```

| Name | Type | Default | Description |
| --- | --- | --- | --- |
| `baseURL` (required) | `string` | | Server origin plus any `prefix`, for example `"https://example.com/beavory"`. HTTP or HTTPS, without credentials, query or fragment. The client appends `/api`. |
| `headers` | `HeadersInit` | none | Sent with every request. Copied when the client is created. |
| `credentials` | `RequestCredentials` | `fetch` default | Passed to `fetch`, for example `"include"` for cookies. |
| `fetch` | `typeof fetch` | `globalThis.fetch` | Custom fetch, for example to refresh tokens per request. |

An invalid `baseURL` throws `BeavoryClientError` with code `InvalidConfiguration`.

### listAgents()

```ts
listAgents(options?: RequestOptions): Promise<readonly AgentInfo[]>
```

The Agents the server registered.

Route: `GET /api/agents` ([Agents](http-api.md#agents)).

### getAgent()

```ts
getAgent(id: string): AgentClient
```

A handle for one Agent; makes no request. Takes any id. With a [`Register`](#register), a literal id must be registered and gives a handle typed for that id; an id typed only as `string`, such as one from `listAgents()`, gives a handle typed for any registered Agent.

### listGraphs()

```ts
listGraphs(options?: RequestOptions): Promise<readonly GraphInfo[]>
```

The graphs the server registered.

Route: `GET /api/graphs` ([Graphs](http-api.md#graphs)).

### getGraph()

```ts
getGraph(id: string): GraphClient
```

A handle for one graph; makes no request. Ids are typed as in [`getAgent()`](#getagent).

## Register

```ts
declare module "@beavory/client" {
  interface Register { beavory: typeof beavory }
}
```

An empty interface that an application augments once with its server's `Beavory` type; see [Types from your server](../docs/client/index.md#types-from-your-server). The client reads the `Beavory`'s type-only `"~types"` property and applies `Serialized`, so its declarations import nothing from the server. `AgentClient`, `SessionClient` and `GraphClient` then take the registered Agent's or graph's types: `context` (the `contextSchema` input), interrupts and answers, tool `progress` and `output` in `State`, and a graph's input, `state` and `interrupts`. Without a `Register`, or when the `Beavory` registers no Agents and no graphs, those types are the JSON types below and any id compiles. When it registers Agents but no graphs (or the reverse), the empty side follows the server: a literal id is a compile error, and a `string` id gives the untyped handle. `AgentTypes` and `GraphTypes` are the constraints of those type parameters, exported so a generic helper can take any handle: `function label<A extends AgentTypes>(agent: AgentClient<A>) { ... }`.

## AgentClient

Returned by `client.getAgent(id)`. Routes below start with `/api/agents/:agentId` ([Agents](http-api.md#agents)).

### info()

```ts
info(options?: RequestOptions): Promise<AgentInfo>
```

The Agent's `id`, `model`, `instructions`, `limits`, `contextJsonSchema` and `links` (`AgentInfo`).

Route: `GET`.

### listTools()

```ts
listTools(options?: RequestOptions): Promise<readonly ToolInfo[]>
```

The Agent's tools, each with its `name`, `description` and JSON Schemas (`ToolInfo`).

Route: `GET /tools`.

### plugins

```ts
plugins.list(options?: RequestOptions): Promise<readonly PluginInfo[]>
plugins.attach(id: string, options?: RequestOptions): Promise<void>
plugins.detach(id: string, options?: RequestOptions): Promise<void>
```

The plugins of the Agent's Controller. A `PluginInfo` has the plugin's `id`, `version`, `attached`, its `tools` (`ToolInfo`), its `hooks` (`{ event, kind }`) and all its `capabilities` (`{ kind, id }`).

`detach` takes a plugin off for everyone who uses the Agent, from the next run, until `attach` or a restart of the server; it stays in the list with `attached: false`. The server answers 403 `Forbidden` unless it [lets callers do this](server.md#constructor), and 404 `SessionsNotSupported` for an Agent without a Controller.

Routes: `GET /plugins`, `POST /plugins/:pluginId/attach`, `POST /plugins/:pluginId/detach`.

### listStreams()

```ts
listStreams(options?: ExecutionListOptions<StreamData["status"]>): Promise<Page<ListedStreamData>>
```

This Agent's executions on every Thread, newest first. `owned` says whether a live server holds the Thread: a `"running"` execution that is not owned was cut off. An Agent without a Controller stores no runs, and the server answers 404 `SessionsNotSupported`.

Route: `GET /streams`.

### generate()

```ts
generate<I extends AgentInput>(
  input: I,
  ...[options]: CallArguments<ExecutionOptionsFor<I>>
): Promise<GenerateResult>
```

Runs the Agent and returns its outcome. `generate()` resolves when the run ends, whatever its status: a failed run, including a model provider failure, resolves with `status: "failed"` and `error` set (its `message` is the server's generic one). It throws only when the server answers an error status because nothing ran or the outcome could not be stored.

See [Inputs and options](#inputs-and-options) and [Cancellation](#cancellation).

Route: `POST /generate`.

### stream()

```ts
stream<I extends AgentInput>(
  input: I,
  ...[options]: CallArguments<ExecutionOptionsFor<I>>
): Promise<StateStream>
```

Runs the Agent and returns its states as they change; see [Streams](#streams). Resolves once the SSE response opens. Leaving a stream only stops viewing it: the execution goes on.

See [Inputs and options](#inputs-and-options) and [Cancellation](#cancellation).

Route: `POST /stream` (SSE).

### sendSignal()

```ts
sendSignal(input: SignalInput, options?: RequestOptions): Promise<void>
```

Sends a signal to an execution or a Thread. `SignalInput` is `{ content, scope?, persist?, tagName?, attributes?, metadata? }` with exactly one of `streamId` or `threadId`; `scope` filters the target like `abort`'s `scope`.

Route: `POST /signals`.

### abort()

```ts
abort(streamId: string, options?: AbortOptions & { scope?: Scope }): Promise<void>
```

Stops a running execution; leaving a stream only stops viewing it. It resolves when the server answers: once the cancellation is stored, or, while one of the execution's awaited hooks is running, once the cancel is accepted; `session.abort()` does the same. `AbortOptions` is `{ reason?, signal? }`.

Route: `POST /streams/:streamId/abort`.

### Inputs and options

Like `agent.generate()` in core, `generate()` and `stream()` take one of three inputs (`AgentInput`):

- `Input`, text, a message or messages, starts a new Thread.
- `{ resume: { interrupt, value } }` answers a pending interrupt. `interrupt` is `{ id, threadId, streamId? }`; pass the outcome's `interrupt` as is. Only `id` and `threadId` are sent.
- `{ recover: { threadId, streamId } }` continues an unfinished execution or retries a failed one. Only an Agent the server registered through a Controller can recover; otherwise the server answers 409 `RecoveryUnsupported`.

`ExecutionOptionsFor<I>` is `ExecutionOptions` for new input and `ExecutionOptions` without `id` for a continuation. `CallArguments` makes the options argument required when they have a required key: with a [`Register`](#register), new input to an Agent whose `contextSchema` has a required key needs `context`. Passing both `resume` and `recover`, a `resume` that is not an object with an `interrupt` object, or a `recover` that is not an object or has any key besides `threadId` and `streamId`, rejects with `BeavoryClientError` `InvalidConfiguration` before any request, as in core. A continuation the server rejects before it starts throws `BeavoryClientError` with the error status, from `stream()` too.

`ExecutionOptions` extends `RequestOptions`:

| Name | Type | Description |
| --- | --- | --- |
| `id` | `string` | Stream ID of a new execution; a `resume` or `recover` does not take it. When it is left out, the client generates one if you pass `signal`, and the server otherwise. |
| `model` | `string \| ModelRef` | A model ID, or `{ providerId, modelId, connectionId? }`. The first segment is the provider id; a model id that itself contains `/` is written after it, e.g. `openai/vendor/model`. |
| `modelOptions` | `JsonObject` | Provider options for this run. |
| `scope` | `Scope` | Scope stored on the new Thread; on a continuation, a filter. The server adds its auth scope. |
| `context` | `JsonObject` | Execution data passed to hooks as `context.context`. With a [`Register`](#register), the Agent's `contextSchema` input. |
| `limits` | `Partial<StreamLimits>` | `maxTurns`, `maxModelAttempts`, `maxToolCalls`, `outputRetries`. |
| `disabledTools` | `readonly string[]` | Names of tools this run does not offer to the model and refuses, as in core. |
| `outputSchema` | `z.ZodType` | A Zod schema the final answer must match, as in core. The client sends its output side as JSON Schema (`outputJsonSchema` on the wire), without the `default` values and without the `pattern` of a string format the server checks, such as `z.email()`'s (it checks the `format`; any other `pattern` is sent and refused), and parses a completed `output` with it, so `output` is `CallOutput<S>`: the schema's output, or `JsonValue` without a schema; a partial `output` while `stream()` runs is the JSON as sent. A completed `output` that fails the schema rejects with `InvalidResponse`; a schema JSON Schema cannot represent rejects with `InvalidConfiguration` before any request. Pass the same schema again to resume or recover. See [Structured output: over HTTP and the client](../docs/agents/structured-output.md#over-http-and-the-client). |

### Cancellation

Aborting the `signal` of `generate()` or `stream()`:

1. aborts that call on the server, with the reason when it is a string that can be stored and the call's `scope`: every call with a `signal` sends a generated `callId`, and the client calls [`POST /calls/:callId/abort`](http-api.md#abort-one-call). Until the call's request reaches the server, that route answers 404 `NotFound`; the client retries it every 50 ms until the call has ended, for up to 30 seconds;
2. keeps the request open, as core does: `generate()` resolves with the outcome, `cancelled` with the reason (or `completed` if the run finished first), and the stream yields up to the cancelled state and ends. A `stream()` aborted before its response still resolves.

The signal stops only what the call runs, as in core. Once the execution stores a question the signal does nothing, and the call answers `suspended`. A call aborted before it starts, such as a `{ resume }` or `{ recover }` still on its way, rejects with the signal's reason and leaves the question or the unfinished execution as it was. `abort()` cancels a question. A signal that is already aborted rejects with its reason before any request.

When the server refuses the abort, or answers 404 for 30 seconds because the call's request never arrived or another server process runs it, the client closes the request or the SSE connection instead, and the call, the pending `stream()` or the stream's next `next()` rejects with the signal's reason. An execution that had started then goes on.

### sessions

Works only for an Agent the server registered through a Controller; its `AgentInfo.links.sessions` is then set. Otherwise the server answers 404 `SessionsNotSupported`. Routes: [Sessions](http-api.md#sessions).

`SessionOptions` extends `RequestOptions` with `id`, `scope`, `model` (a model ID or a `ModelRef`, as in core `createSession()`), `metadata` and `threadId`. `threadId` creates that Thread and selects it.

#### sessions.get()

```ts
sessions.get(id: string): SessionClient
```

A handle for one Session; makes no request.

#### sessions.create()

```ts
sessions.create(options?: SessionOptions): Promise<SessionClient>
```

Creates a Session.

Route: `POST /sessions`.

#### sessions.list()

```ts
sessions.list(options?: ScopedPageOptions): Promise<Page<SessionData>>
```

Sessions, one page at a time.

Route: `GET /sessions`.

### records

Records also need a Controller. Routes: [Records](http-api.md#records).

`AppendRecordInput` is `{ namespace, id?, scope?, data }`. `RecordsOptions` is `{ namespace, scope?, limit?, cursor?, signal? }`.

#### records.append()

```ts
records.append(input: AppendRecordInput, options?: RequestOptions): Promise<RecordData>
```

Stores a record.

Route: `POST /records/:namespace`.

#### records.get()

```ts
records.get(namespace: string, id: string, options?: RequestOptions & { scope?: Scope }): Promise<RecordData>
```

One record.

Route: `GET /records/:namespace/:recordId`.

#### records.list()

```ts
records.list(options: RecordsOptions): Promise<Page<RecordData>>
```

Records of one namespace, one page at a time.

Route: `GET /records/:namespace`.

## SessionClient

Returned by `agent.sessions.create()` or `agent.sessions.get(id)`. Routes below start with `/api/agents/:agentId/sessions/:sessionId` ([Sessions](http-api.md#sessions)).

`ScopedRequestOptions` is `RequestOptions` with `scope`. On every read, a Session and its Threads included, `scope` filters the Session like core `getSession(id, { scope })`: a Session outside it answers 404, and with `auth` a scope that conflicts with the user's answers 403.

`SessionContinuationOptions` is `ExecutionOptions` without `id` and `scope`, which the Session owns: `model`, `modelOptions`, `context`, `limits`, `disabledTools`, `outputSchema` and `signal`. `SessionCallOptions` is the same, with `context` required when a [registered](#register) Agent's `contextSchema` has a required key.

### Cancel a Session call

Aborting the `signal` of `followUp()`, `resume()` or `recover()` cancels that call's execution, as a core call signal does, also after the call returned: the client sends `POST /abort` with `{ reason, streamId }`, the reason when it is a string and the receipt's `streamId`. A queued input is discarded with cause `cancelled`, a running execution is cancelled, and the rest of the queue stays. Aborted before the receipt, the request stays open and the abort is sent once the receipt arrives; the call resolves with the receipt at once, as in core, and the cancellation is stored in the background. Without one after 30 seconds, the request closes and the call rejects with the signal's reason. A refused abort, such as 404 `StreamNotFound` once the execution ended, is ignored. Each call's listener is removed when the signal aborts, which sends that call's abort once, or when the call fails before a receipt; it stays until then, because the client cannot see the execution end. Pass one signal per call, as with `fetch`: a signal reused across calls holds one listener per call and sends one abort per call. A signal that is already aborted rejects with its reason before any request.

### info()

```ts
info(options?: ScopedRequestOptions): Promise<SessionInfo>
```

The Session's `id`, `agentId`, `scope`, `metadata`, `selectedThreadId`, `model`, `idle` and `disposed` (`SessionInfo`).

Route: `GET`.

### dispose()

```ts
dispose(options?: RequestOptions): Promise<void>
```

Disposes the Session's live runtime on the server. The stored Session stays.

Route: `POST /dispose`.

### followUp()

```ts
followUp(input: Input, ...[options]: CallArguments<SessionCallOptions>): Promise<ExecutionReceipt>
```

Queues input and returns `{ streamId, threadId }`, not the answer; `streamId` is the id the input's run will have; the server answers 429 `InputQueueFull` when the queue is full.

Route: `POST /follow-up`.

### resume()

```ts
resume(input: ResumeInput, options?: SessionContinuationOptions): Promise<ExecutionReceipt>
```

Answers the question a suspended execution waits for. Takes `{ interrupt: { id }, value }`, so the state's `interrupt` can be passed as is, and returns `{ streamId, threadId }`. An input without an `interrupt` object rejects with `InvalidConfiguration` before any request.

Route: `POST /resume`.

### recover()

```ts
recover(input: RecoverInput, options?: SessionContinuationOptions): Promise<ExecutionReceipt>
```

Continues an unfinished execution. Takes `{ streamId }` and returns `{ streamId, threadId }`. An input that is not an object rejects with `InvalidConfiguration` before any request.

It also retries a `"failed"` execution, for a retry button; see [Retry a failed execution](../docs/agents/errors-and-retries.md#retry-a-failed-execution).

Route: `POST /recover`.

### sendSignal()

```ts
sendSignal(input: SessionSignalInput, options?: RequestOptions): Promise<void>
```

Signals the selected Thread like core `session.sendSignal()`; `SessionSignalInput` is `{ content, persist?, tagName?, attributes?, metadata? }`, and the server answers 409 `ThreadNotSelected` without a selected Thread.

Route: `POST /signals`.

### abort()

```ts
abort(options?: AbortOptions): Promise<void>
```

Cancels the Session's current execution, or the question it waits for, like core [`session.abort()`](session.md#abort). It resolves as [`abort()` on an Agent](#abort) does.

Route: `POST /abort`.

### followUp.count()

```ts
followUp.count(options?: ScopedRequestOptions): Promise<number>
```

The number of inputs waiting in the queue.

Route: `GET /queue`.

### followUp.isEmpty()

```ts
followUp.isEmpty(options?: ScopedRequestOptions): Promise<boolean>
```

`true` when no input is waiting.

Route: `GET /queue`.

### model.info()

```ts
model.info(options?: ScopedRequestOptions): Promise<ModelInfo>
```

The selected model.

Route: `GET /model`.

### model.list()

```ts
model.list(options?: ScopedRequestOptions): Promise<readonly ModelInfo[]>
```

The models the Session can switch to on the current connection, the selected one first.

Route: `GET /models`.

### model.switch()

```ts
model.switch(model: string | ModelRef, options?: RequestOptions & { modelOptions?: JsonObject }): Promise<void>
```

Selects another model for future input. Reads a string like core `session.model.switch()`: an id from `model.list()`, or a model ID on the current provider; `modelOptions` apply over the model's defaults.

Route: `PUT /model`.

### model.setEffort()

```ts
model.setEffort(level: string, options?: RequestOptions): Promise<void>
```

Maps an effort level to provider options, like core [`session.model.setEffort()`](session.md#modelseteffort).

Route: `PUT /model/effort`.

### state.get()

```ts
state.get(options?: ScopedRequestOptions): Promise<State>
```

The latest render snapshot, like core [`session.state.get()`](session.md#stateget).

Route: `GET /state`.

### state.stream()

```ts
state.stream(options?: ScopedRequestOptions): Promise<StateStream>
```

The Session's states as they change; see [Streams](#streams). Open `state.stream()` before you submit input. The state stream stays open between runs, so a terminal status is not its end. Its `signal` only closes it; its `abort()` calls `session.abort()`.

Route: `GET /state/stream` (SSE).

### thread

Routes: [Threads](http-api.md#threads), below the Session path.

`CreateThreadOptions` is `{ id?, title?, messages?, metadata? }`. `ThreadTarget` is `{ threadId, signal? }`. `ForkOptions` adds `id?`, `atCheckpointId?`, `atMessageId?` and `metadata?`.

#### thread.get()

```ts
thread.get(id: string): ThreadClient
```

A handle for one Thread; makes no request.

#### thread.create()

```ts
thread.create(options?: CreateThreadOptions): Promise<ThreadClient>
```

Creates a Thread and selects it.

Route: `POST /threads`.

#### thread.list()

```ts
thread.list(options?: ScopedPageOptions): Promise<Page<ThreadData>>
```

The Threads in the Session's scope that its Agent created or forked, one page at a time.

Route: `GET /threads`.

#### thread.switch()

```ts
thread.switch(id: string, options?: RequestOptions): Promise<ThreadClient>
```

Selects an existing Thread.

Route: `PUT /thread`.

#### thread.rename()

```ts
thread.rename(title: string, options: ThreadTarget): Promise<void>
```

Sets the Thread's title.

Route: `PATCH /threads/:threadId`.

#### thread.fork()

```ts
thread.fork(options: ForkOptions): Promise<ThreadClient>
```

Copies a Thread. Does not select the fork.

Route: `POST /threads/:threadId/fork`.

#### thread.delete()

```ts
thread.delete(options: ThreadTarget): Promise<void>
```

Soft-deletes a Thread.

Route: `DELETE /threads/:threadId`.

#### thread.purge()

```ts
thread.purge(options: ThreadTarget): Promise<void>
```

Permanently removes a Thread that was already soft-deleted.

Route: `DELETE /threads/:threadId?permanent=true`.

## ThreadClient

Returned by `session.thread.get(id)`, `create()`, `switch()` and `fork()`. Routes below start with `.../sessions/:sessionId/threads/:threadId` ([Threads](http-api.md#threads)).

Every read takes `scope`, which filters the Session the Thread is read through, as on [SessionClient](#sessionclient). `HistoryOptions` adds `atCheckpointId` to `ScopedPageOptions`; `HistoryPage` adds the `checkpointId` and `revision` it was read at. `ExecutionListOptions` adds a `status` filter.

### info()

```ts
info(options?: ScopedRequestOptions): Promise<ThreadDescriptor>
```

The Thread's `id` and `scope` (`ThreadDescriptor`).

Route: `GET`.

### snapshot()

```ts
snapshot(options?: ScopedRequestOptions): Promise<SnapshotData>
```

The current checkpoint (`CheckpointData`) with `activeStreamId`, `currentCheckpointId` and `usage`.

Route: `GET /snapshot`.

### getHistory()

```ts
getHistory(options?: HistoryOptions): Promise<HistoryPage>
```

Messages of the Thread, one page at a time.

Route: `GET /history`.

### listCheckpoints()

```ts
listCheckpoints(options?: ScopedPageOptions): Promise<Page<CheckpointSummary>>
```

Checkpoint summaries, one page at a time.

Route: `GET /checkpoints`.

### getCheckpoint()

```ts
getCheckpoint(id: string, options?: ScopedRequestOptions): Promise<CheckpointData>
```

One checkpoint.

Route: `GET /checkpoints/:checkpointId`.

### listStreams()

```ts
listStreams(options?: ExecutionListOptions): Promise<Page<StreamData>>
```

Execution records.

Route: `GET /streams`.

### getStream()

```ts
getStream(id: string, options?: ScopedRequestOptions): Promise<StreamData>
```

One execution record.

Route: `GET /streams/:streamId`.

### listTurns()

```ts
listTurns(options?: ExecutionListOptions): Promise<Page<TurnData>>
```

Turn records.

Route: `GET /turns`.

### listModelAttempts()

```ts
listModelAttempts(options?: ExecutionListOptions): Promise<Page<ModelAttemptData>>
```

Model request records.

Route: `GET /model-attempts`.

### listToolExecutions()

```ts
listToolExecutions(options?: ExecutionListOptions): Promise<Page<ToolExecutionData>>
```

Tool execution records.

Route: `GET /tool-executions`.

### listInterrupts()

```ts
listInterrupts(options?: ExecutionListOptions): Promise<Page<InterruptData>>
```

Questions raised on the Thread.

Route: `GET /interrupts`.

### getInterrupt()

```ts
getInterrupt(id: string, options?: ScopedRequestOptions): Promise<InterruptData>
```

One question.

Route: `GET /interrupts/:interruptId`.

## GraphClient

Returned by `client.getGraph(id)`. Routes below start with `/api/graphs/:graphId` ([Graphs](http-api.md#graphs)).

### info()

```ts
info(options?: RequestOptions): Promise<GraphInfo>
```

What the server tells about the graph (`GraphInfo`).

Route: `GET`.

### run()

```ts
run<In extends GraphInput>(
  input: In,
  ...[options]: CallArguments<GraphCallOptionsFor<In>>
): Promise<GraphOutcomeData>
```

Resolves with the outcome (`GraphOutcomeData`, without a checkpoint) when the run completes, suspends, stops, fails or is cancelled; a stopped, failed or cancelled run resolves, it does not throw. Its `status` and `reason` mean what they mean on an Agent outcome: `stopped` with reason `GraphStepLimit` at `maxSteps`, the cancel reason when cancelled, the error's code when failed.

See [Graph inputs and options](#graph-inputs-and-options).

Route: `POST /run`.

### stream()

```ts
stream<In extends GraphInput>(
  input: In,
  ...[options]: CallArguments<GraphCallOptionsFor<In>>
): Promise<GraphEventStream & { readonly runId: string }>
```

Runs the graph and returns its events. Resolves once the response arrives; its `runId` comes from the `beavory-run-id` header, so it is known before the first event. Leaving a `stream()` does not cancel the run.

See [Graph inputs and options](#graph-inputs-and-options).

Route: `POST /stream` (SSE).

### runs.get()

```ts
runs.get(runId: string): GraphRunClient
```

A handle for one run; makes no request.

### runs.list()

```ts
runs.list(options?: GraphRunsOptions): Promise<Page<GraphRunData>>
```

Stored runs, one page at a time.

Route: `GET /runs`.

### Graph inputs and options

`GraphInput` is the run's input (a `JsonObject`), `{ resume: { runId: string; answers: readonly GraphAnswerInput[] } }`, which continues a suspended run, or `{ recover: { runId: string } }`, which retries a failed run or continues a crashed run once its lease expired, as `graph.run()` takes in core. A recover with any other key beside it rejects with `InvalidConfiguration` before any request. `GraphAnswerInput` is `{ interrupt: { id: string }; value: JsonValue }`: pass a run's `interrupts[i]` as `interrupt` as is; only its `id` is sent. Answering a run that is not suspended rejects with 409 `GraphRunConflict`.

`GraphCallOptionsFor<In>` is `GraphCallOptions`, with `context` required for a new run when a [registered](#register) graph's `contextSchema` has a required key, and refusing a `runId` for a resume, even from an options variable built beforehand. `GraphCallOptions` extends `RequestOptions` with the graph's call options, without the store the server passes:

| Name | Type | Description |
| --- | --- | --- |
| `runId` | `string` | Id of a new run; a resume names its run in `resume.runId`, so its options type refuses a `runId` (`runId?: never`; the server refuses one with 400). With a `runId` of your own, retrying a request that failed in transit answers 409 `GraphRunConflict` instead of running the graph twice, and `runs.get(runId)` reads the run. When it is left out, the client generates one with `crypto.randomUUID()` and sends it. |
| `maxSteps` | `number` | The run's step limit, 25 by default. |
| `scope` | `Scope` | Scope stored on the new run; on a resume, a filter. The server adds its auth scope. |
| `context` | `JsonObject` | Parsed by the graph's `contextSchema` and stored with the run; a resume without it reuses the stored context. With a [`Register`](#register), the `contextSchema` input. |

Aborting `signal` stops what the call runs, as for an Agent ([Cancellation](#cancellation)): `run()` resolves with the `cancelled` outcome and `stream()` ends with its cancelled `graph.end`. A run that suspended keeps its questions, and a resume or recover aborted before it starts rejects with the signal's reason and leaves the run as it was; `runs.get(runId).abort()` cancels a suspended run.

`GraphRunOptions` is `{ scope?, signal? }`. `GraphRunsOptions` adds `status`, `limit` and `cursor`.

## GraphRunClient

Returned by `graph.runs.get(runId)`. Routes below start with `/api/graphs/:graphId/runs/:runId`.

### info()

```ts
info(options?: GraphRunOptions): Promise<GraphRunData>
```

The stored run.

Route: `GET`.

### steps()

```ts
steps(options?: ScopedPageOptions): Promise<Page<GraphStepData>>
```

The run's steps, one page at a time.

Route: `GET /steps`.

### agents()

```ts
agents(options?: ScopedPageOptions): Promise<Page<GraphAgentData>>
```

The Agents that the run's nodes called with `ctx.signal`, by step and start, with their model calls, tool calls and messages. The fields are those of [`GraphAgentRecord`](graph.md#graphagentrecord); an error has no message, as everywhere over HTTP.

Route: `GET /agents`.

### abort()

```ts
abort(options?: GraphAbortOptions): Promise<void>
```

Stops a running or suspended run, or one whose process crashed and whose lease expired, and resolves once the server has stored it as `cancelled`. `GraphAbortOptions` is `{ reason?, scope?, signal? }`. A run that already ended, or that another server process runs, rejects with 409 `GraphRunConflict`.

Route: `POST /abort`.

### delete()

```ts
delete(options?: GraphRunOptions): Promise<void>
```

Deletes the run. On a running run it aborts it first, then deletes it.

Route: `DELETE`.

### Answer a suspended run

```ts
const data = await review.runs.get(runId).info();
const answers = data.interrupts.map(interrupt => ({ interrupt, value: { ok: true } }));
const done = await review.run({ resume: { runId, answers } });
```

## EvalsClient

`client.evals`: the operations of [`Evals`](evals.md) with the same names and inputs. Each takes `{ scope?, signal? }` with its options. An unknown id rejects with 404.

| Group | Methods |
| --- | --- |
| `datasets` | `create`, `get`, `list`, `update`, `delete` |
| `cases` | `create`, `createFromRun`, `get`, `list`, `update`, `delete` |
| `scorers` | `list` |
| `experiments` | `start`, `get`, `list`, `results`, `answer`, `continue`, `cancel`, `compare`, `delete` |
| `monitor` | `scores`, `summary`, `delete` |
| `feedback` | `create` |

There is no `experiments.run`: start the experiment and read it until its `status` is no longer `running`. `signal` only closes the request; `cancel` stops the experiment. There is no `monitor.run` either: your server calls it. `delete` resolves without a value. See [what differs over HTTP](../docs/evals/server-and-client.md#use-them-from-the-client).

Routes: [Evals](http-api.md#evals).

## Streams

```ts
interface StateStream extends AsyncIterable<StateEvent> {
  readonly id: string | null;
  readonly threadId: string | null;
  abort(reason?: string): Promise<void>;
}
interface GraphEventStream extends AsyncIterable<GraphStreamEvent> {}
// graph.stream() resolves with GraphEventStream & { readonly runId: string }
```

- `StateStream.id` and `threadId` come from the `beavory-stream-id` and `beavory-thread-id` response headers, sent before the first event, so they are known before you read. A Session state stream has `id: null` and the selected Thread's `threadId`, or `null` without one. `abort(reason?)` aborts the execution through `agent.abort(id)`, or the Session through `session.abort()`, then closes the stream; it rejects with the server's error, such as 409 `AlreadyTerminal` after the run ended, once the stream is closed. On an Agent stream whose response named no stream id it throws `InvalidState` and leaves the stream open.
- `StateStream` yields `state.changed` events. Each `StateEvent` has `type`, `timestamp`, event context such as `sessionId` and `threadId`, and the full `payload.state`, so you can render each one as is. Other SSE events are skipped.
- A graph stream's `runId` comes from the `beavory-run-id` response header, or else the `runId` the call sent (the client always sends one); a header that is not percent-encoded throws `InvalidResponse`.
- `GraphEventStream` yields each graph event in order: `graph.started`, `step.start`, `node.progress`, `node.agent`, `node.end`, `step.end`, then `graph.suspended` or `graph.end`, which carry the run's `outcome` (`GraphOutcomeData`, without a checkpoint); `graph.end` covers completed, stopped, failed and cancelled runs. See `GraphStreamEvent` for each shape.
- A stream has one consumer. Iterating it a second time throws `ConsumerAlreadyAttached`.
- Breaking out of the loop closes the connection. On the server this detaches the viewer; it does not stop the execution or the graph run. Aborting the `signal` of `agent.stream()` or `graph.stream()` aborts the run, and the stream then ends with its cancelled state or `graph.end` ([Cancellation](#cancellation)); on the other streams it only closes the connection.
- A response that is not `text/event-stream`, an invalid event and an event over 64 Mi characters throw `InvalidResponse`.

## RequestOptions

```ts
interface RequestOptions { signal?: AbortSignal }
```

Aborting `signal` cancels the request and rejects with the signal's reason, not a `BeavoryClientError`. `agent.generate()`, `agent.stream()`, `graph.run()` and `graph.stream()` abort the run instead and end with its cancelled outcome; see [Cancellation](#cancellation). A Session's `followUp()`, `resume()` and `recover()` cancel the call's execution and resolve with the receipt; see [Sessions](#sessionclient).

## BeavoryClientError

```ts
class BeavoryClientError extends Error
```

| Field | Type | Description |
| --- | --- | --- |
| `code` | `string` | One of the codes below. |
| `message` | `string` | The server's message for `HttpError`, when it sent one. |
| `status` | `number \| undefined` | HTTP status, for `HttpError` and `InvalidResponse` from a response. |
| `remote` | `ErrorInfo \| undefined` | The server's `error` object, when the body is a Beavory error. Read `remote.code`, for example `SessionsNotSupported`. |
| `source` | `"beavory"` | Always `"beavory"`. |
| `name` | `string` | `"BeavoryClientError"`. |

`toJSON()` returns an `ErrorInfo` whose `retryable` is the server's `remote.retryable`, or, without a `remote` (such as a proxy's error page), `true` for HTTP status 408, 429 or 500 and above. `BeavoryClientError.isInstance(value)` checks the class.

| Code | When |
| --- | --- |
| `InvalidConfiguration` | Invalid `baseURL`, an empty, `.` or `..` resource ID, or an `outputSchema` JSON Schema cannot represent. |
| `HttpError` | The server answered a non-2xx status. `status` is set, and `remote` holds the body's `error` when it is a valid `ErrorInfo`. A proxy page leaves `remote` undefined and the message `HTTP request failed (<status>)`. |
| `InvalidResponse` | A success body that is not a JSON object or array, an invalid SSE response or event, or a completed `output` that fails the call's `outputSchema`. |
| `ConsumerAlreadyAttached` | A stream is iterated twice. |
| `InvalidState` | `abort()` on an Agent stream whose response named no stream id. |

Network and abort failures come from `fetch` unchanged. A successful request can still report a failed run, including a provider failure in `generate()`: check `status` and `error` in the result or state.

```ts
try {
  await agent.info();
} catch (error) {
  if (BeavoryClientError.isInstance(error) && error.code === "HttpError") {
    console.error(error.status, error.remote?.code, error.message);
  } else throw error;
}
```

See [HTTP status mapping](errors.md#http-status-mapping) for which server codes give which status.

## Types

All exported types are JSON shapes of what the server sends; dates are ISO strings. The Agent and graph types (`GenerateResult`, `State`, `StateEvent`, `AgentInput`, `ResumeTarget`, `ResumeInput`, `GraphInput`, `GraphAnswerInput`, `GraphOutcomeData`, `GraphStreamEvent` and the streams) take an optional type argument that the handles fill from a [`Register`](#register); you never write it. `GenerateResult`, `State`, `StateEvent` and `StateStream` take a second one, the `output` type, which `generate()` and `stream()` fill from the call's `outputSchema` as `CallOutput<S>`.

| Group | Types |
| --- | --- |
| Options | `BeavoryClientOptions`, `RequestOptions`, `ExecutionOptions`, `ExecutionOptionsFor`, `CallArguments`, `SessionCallOptions`, `SessionContinuationOptions`, `SessionOptions`, `CreateThreadOptions`, `ThreadTarget`, `ForkOptions`, `PageOptions`, `ScopedRequestOptions`, `ScopedPageOptions`, `ExecutionListOptions`, `HistoryOptions`, `AbortOptions`, `RecordsOptions`, `GraphRunOptions`, `GraphCallOptions`, `GraphCallOptionsFor`, `GraphAbortOptions`, `GraphRunsOptions` |
| Inputs | `Input` (text, a message or messages), `AgentInput`, `ResumeTarget`, `RecoverTarget`, `ResumeInput`, `RecoverInput`, `SignalInput`, `SessionSignalInput`, `AppendRecordInput`, `GraphInput`, `GraphAnswerInput` |
| Agents and sessions | `AgentInfo`, `ToolInfo`, `GenerateResult`, `SessionInfo`, `SessionData`, `ModelInfo`, `ExecutionReceipt`, `State`, `StateEvent` |
| Threads | `ThreadDescriptor`, `ThreadData`, `SnapshotData`, `CheckpointData`, `CheckpointSummary`, `HistoryPage`, `StreamData`, `TurnData`, `ModelAttemptData`, `ToolExecutionData`, `InterruptData`, `RecordData` |
| Graphs | `GraphInfo`, `GraphRunData`, `GraphRunStatus`, `GraphStepData`, `GraphInterruptData`, `GraphOutcomeData`, `GraphOutcomeStatus`, `GraphStreamEvent` |
| Evals | `EvalDatasetData`, `EvalCaseData`, `EvalExperimentData`, `EvalResultData`, `EvalComparisonData`, `EvalRunScoreData`, `EvalScoreDayData`, `EvalExperimentStatus`, `EvalResultStatus`, `CreateEvalDataset`, `EvalDatasetChanges`, `CreateEvalCase`, `EvalCaseChanges`, `EvalAnswer`, `CreateFeedback`, `StartExperimentOptions`, `ContinueExperimentOptions`, `EvalDatasetsOptions`, `EvalDatasetPageOptions`, `EvalResultsOptions`, `EvalRunScoresOptions`, `EvalScoreDaysOptions` |
| Helpers | `Page<T>`, `Serialized<T>`, `CallOutput<S>`, `Register` |
| JSON shapes | `Scope`, `JsonValue`, `JsonObject`, `ErrorInfo`, `ModelRef` |

`AgentInfo` is `{ id, model, instructions, limits, contextJsonSchema, links: { sessions? } }`; `contextJsonSchema` is the JSON Schema of the `context` the Agent takes, `null` without a `contextSchema`. `ToolInfo` is `{ name, description, inputJsonSchema, outputJsonSchema?, progressJsonSchema?, contextJsonSchema?, payloadJsonSchema?, responseJsonSchema }`; the optional schemas are present when the tool declares them, and `responseJsonSchema` is `{}` for a tool that takes no response. `SessionInfo` is `{ id, agentId, scope, metadata, selectedThreadId, model, idle, disposed }`. `GraphInfo` is `{ id, nodes, mermaid, inputJsonSchema, contextJsonSchema, interruptions, links: { runs } }`. `GraphRunData` has `graphId`, `runId`, `scope`, `status`, `version`, `input`, `context`, `state`, `interrupts`, `reason`, `error`, `createdAt`, `updatedAt` and `leaseExpiresAt` (until when a `running` run's writer holds it, else `null`); the server never sends a run's checkpoint.

The package does not export the other helper shapes these types use, such as `MessageData`. Read them from a field type, for example `State["messages"][number]`.

## Related

- [HTTP API](http-api.md): the routes these methods call.
- [Server API](server.md): the server side.
- [Client](../docs/client/index.md) guide, [Streaming](../docs/agents/streaming.md), [Sessions](../docs/sessions/index.md).
- [Errors](errors.md).
