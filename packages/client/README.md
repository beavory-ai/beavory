# @beavory/client

Typed HTTP/SSE access to a Beavory server from a browser or Node.js. Uses native fetch; no UI framework dependency.

```sh
pnpm add @beavory/client zod
```

```ts
import { BeavoryClient } from "@beavory/client";

const client = new BeavoryClient({
  baseURL: "http://localhost:4117",
  // headers: { Authorization: "Bearer ..." },
  // credentials: "include", // for browser cookie authentication
});

const agents = await client.listAgents();
const agent = client.getAgent(agents[0]!.id);
const result = await agent.generate("Hello");
if (result.status !== "completed") console.error(result.status, result.error);
else console.log(result.text);

for await (const event of await agent.stream("Explain the result")) {
  console.log(event.payload.state);
}
```

Each direct Agent call with new input starts its own execution with a new Thread. As in core, `generate` and `stream` also take `{ resume: { interrupt, value } }` to answer a pending interrupt (pass the outcome's `interrupt` as is) and `{ recover: { threadId, streamId } }` to continue or retry an execution of an Agent registered through a Controller. For a continuing conversation, use `agent.sessions` on an Agent the server registered through a Controller (its descriptor has `links.sessions`), described in the [client guide](../../examples/guide/docs/client/index.md).

## Configuration and resources

`baseURL` is required and includes any integration prefix: `https://example.com/beavory` calls `/beavory/api/...`. Optional `headers`, `credentials` and a native-compatible `fetch` override apply to JSON and SSE requests. Authentication and CORS policy belong to the application/server. This package has no runtime dependencies and one peer, `zod`, for `outputSchema`: installing it does not install `@beavory/core` or `@beavory/server`, and it imports nothing from zod at run time. Its JSON request/response types are self-contained; core is used only as a compatibility oracle in repository tests. To type the handles from your server, declare `declare module "@beavory/client" { interface Register { beavory: typeof beavory } }` once with a type-only import of your `Beavory`; see [Types from your server](../../examples/guide/docs/client/index.md#types-from-your-server).

`getAgent`, `agent.sessions.get` and `session.thread.get` construct local handles without fetching or creating server resources. Call `info()` to fetch their descriptors. `agent.sessions.create` and thread `create/switch/fork` return handles using the response ID without a second request. Lists retain the server's arrays or `{ items, nextCursor }` pages.

| Resource | Methods |
| --- | --- |
| Client | listAgents, getAgent, listGraphs, getGraph, evals |
| Agent | info, listTools, generate, stream, sendSignal, abort; plugins.list/attach/detach; sessions.create/get/list; records.append/get/list |
| Session | info, dispose, followUp, resume, recover, sendSignal, abort; queue.count/isEmpty; model.info/list/switch/setEffort; state.get/stream |
| Session thread | create, get, list, switch, rename, fork, delete, purge |
| Graph | info, run, stream; runs.get/list |
| Graph run | info, steps, abort, delete |
| Evals | datasets.create/get/list/update/delete; cases.create/createFromRun/get/list/update/delete; scorers.list; experiments.start/get/list/results/answer/continue/cancel/compare/delete; monitor.scores/summary/delete; feedback.create |
| Thread | info, snapshot, getHistory, listCheckpoints, getCheckpoint, getStream, getInterrupt, listStreams, listTurns, listModelAttempts, listToolExecutions, listInterrupts |

All network operations accept an optional `signal`, combined with domain options where present. Session `followUp`, `resume` and `recover` take core's Session call options (`model`, `modelOptions`, `context`, `limits`, `disabledTools`, `outputSchema`); Agent calls also take `scope`, and `id` for new input. As in core, `outputSchema` is a Zod schema: the client sends it as JSON Schema within the server's limits and parses a completed `output` with it, so `output` is typed; a completed `output` that fails it rejects with `InvalidResponse`. Graph `run` and `stream` take the run's input, `{ resume: { runId, answers } }` or `{ recover: { runId } }`, with the graph's call options (`runId`, `maxSteps`, `scope`, `context`); aborting their `signal` cancels a running run on the server, which answers its `cancelled` outcome, and leaves a suspended one. Inputs contain JSON data, model IDs/refs and encoded messages, not executable plugins/model adapters. Responses are JSON DTOs, not core class instances. Execution and record timestamps remain strings.

## Streams and errors

`await graph.stream(...)` returns a single-consumer `AsyncIterable<GraphStreamEvent>` with the run's `runId`, from the `beavory-run-id` header: every graph event in order, starting with `graph.started`. Leaving it does not cancel the run.
Graph events with missing or invalid required fields terminate iteration with `InvalidResponse`.

`await agent.stream(...)` and `await session.state.stream(...)` eagerly open the connection and return a single-consumer `StateStream`: an `AsyncIterable<StateEvent>` with `id` and `threadId` from the `beavory-stream-id`/`beavory-thread-id` headers (`id` is `null` on a Session stream) and `abort(reason?)`, which aborts the execution (or the Session), then closes the stream. Each event carries a complete `payload.state`, including current text/reasoning, tool activity, interruption and execution error. Inspect it directly; no token reducer is required. Open Session observation before submitting `followUp`.

Breaking iteration closes the local connection; it does not abort server execution. Aborting the `signal` of `agent.generate()` or `agent.stream()` aborts the execution on the server (also before the response) and, as in core, the call ends with the cancelled outcome: `generate` resolves `cancelled`, and the stream ends with the cancelled state. A question that waits for a person stays: the call answers `suspended`, and a resume aborted before it starts rejects with the signal's reason. Only when the server refuses the abort, or does not find the call for 30 seconds, does the client close the request and reject with the signal's reason. On other methods, such as `session.state.stream()` or `evals.experiments.start()`, the signal only closes the request. Use `session.abort({ reason })`, `agent.abort(streamId, { reason })` or `graph.runs.get(runId).abort({ reason })` to stop other work. Agent streams end at response EOF; Session observation normally stays open. Consume promptly or cancel when the view is destroyed.

HTTP/protocol failures throw `BeavoryClientError` with `code`, optional `status` and optional `remote` ErrorInfo. It extends native `Error`, with `isInstance()` and `toJSON()`; it does not inherit from backend `BeavoryError`. Native network and abort errors retain their original identity. Failed executions in successful JSON/state responses remain data; inspect `error` and `status`. `generate` resolves every run that ran, including a model provider failure, with its `status` (`"failed"` with `error`, whose message the server replaces with a generic one); it rejects only when the server answers an error status. SSE EOF alone is not proof of execution success.

The client closes the stream and throws `InvalidResponse` if buffered SSE lines for a single event exceed 64 Mi characters, including an incomplete line.

No automatic retries, reconnects or mutation replay. After reconnecting to the same Session, the server sends its current state; it does not replay every intermediate event. A disconnected mutation may already have been admitted: inspect server state instead of blindly resending it.

The SDK follows the current Beavory HTTP API, which has no version negotiation. Browser bundle and Web API behavior are tested; a real browser UI end-to-end flow remains part of TD-002. UI components, AI SDK adapters and plugin installation/management are outside this package.
