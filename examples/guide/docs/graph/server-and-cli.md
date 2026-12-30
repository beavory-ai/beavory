---
title: Server and CLI
description: "Start graphs over HTTP or from the command line."
---

# Server and CLI

Register a graph once and call it from a browser, another service or your terminal.

## Serve graphs over HTTP

Register each graph on the `Beavory` runtime of [`@beavory/server`](../server/index.md):

```ts
// src/index.ts
import { Beavory } from "@beavory/server";
import { LibsqlStorage } from "@beavory/libsql";
import Database from "libsql";
import { report } from "./graph.js";

export default new Beavory({
  storage: new LibsqlStorage({ database: new Database("./app.db") }),
  graphs: [report],
});
```

This adds `/api/graphs` routes to describe a graph, run or stream it, list its runs, read a run and its steps, abort and delete, in the caller's scope. `POST /api/graphs/:graphId/run` and `/stream` take the same body as `graph.run()` and `graph.stream()`: `{ input, options }` for a new run, or `{ resume: { runId, answers }, options }` to continue a suspended one, where `options` holds `runId` (new runs only), `maxSteps`, `scope` and `context`. The [HTTP API reference](../../reference/http-api.md#graphs) lists every route.

```mermaid
%% A client calls the server, the server runs the graph, and the graph saves every step in the store.
sequenceDiagram
  participant Client
  participant Server
  participant Graph
  participant Store
  Client->>Server: run or stream
  Server->>Graph: start the run
  Graph->>Store: save each step
  Graph-->>Server: outcome
  Server-->>Client: outcome
```

From [`@beavory/client`](../client/index.md):

```ts
// src/client.ts
import { BeavoryClient } from "@beavory/client";

const client = new BeavoryClient({ baseURL: "http://127.0.0.1:4117" });
const graph = client.getGraph("report");

const run = await graph.run({ topic: "solid-state batteries" });
if (run.status === "suspended") {
  const answers = [{ interrupt: run.interrupts[0]!, value: { approved: true } }];
  const done = await graph.run({ resume: { runId: run.runId, answers } });
  console.log(done.status, done.state);
}

const events = await graph.stream({ topic: "sodium-ion batteries" });
console.log("run", events.runId);
for await (const event of events) {
  if (event.type === "node.progress") console.log(event.progress);
}
```

- **The same calls as in process.** `run` answers the outcome that `graph.run()` resolves with, without its checkpoint: `completed`, `suspended` with its `interrupts`, `stopped`, `failed` or `cancelled`, all with HTTP 200. Errors before the run starts keep their status: input, answers or context their schemas reject answer 400; an unknown run or interrupt 404; a `runId` already taken, a run that is not suspended or one already being resumed, 409 `GraphRunConflict`.
- **Checkpoints stay on the server.** Responses and events never contain one. A client answers a run's `interrupts` with `{ interrupt: { id }, value }` records; the client sends only each interrupt's `id`, so you can pass `run.interrupts[i]` as is.
- **The stream names its run first.** `POST .../stream` answers with a `beavory-run-id` header before any event, so a client knows the run before it reads; `@beavory/client` exposes it as `events.runId`.
- **Context is a call option.** Pass it in `options.context`; the graph's `contextSchema` parses it, and the run stores it for its resumes.
- **Disconnecting does not cancel a run.** It finishes and is stored; read it later with `graph.runs.get(runId).info()`.
- **Abort and shutdown.** `POST .../runs/:runId/abort` stops a run with its `reason`, or `"Cancelled"` without one, and answers once it is stored as `cancelled`; the `run` request waiting on it answers the `cancelled` outcome, and its stream ends with one. It also cancels a `suspended` run, and a run whose process crashed once its lease expired, as an Agent abort cancels a stored execution. A run that ended, or that another process runs, answers 409 `GraphRunConflict`, as an ended Agent execution answers 409, and an unknown one 404. An abort that arrives while the request is still claiming its run waits for the run to start; one that arrives before a new run is stored answers 404. `beavory.shutdown()` cancels runs still in progress with the reason `Beavory is shut down` and waits until they are stored as `cancelled`; waiting `run` requests answer the `cancelled` outcome. It never closes your database connection.

## Run graphs from the CLI

The CLI loads the default `Beavory` export of `src/index.ts` and runs its graphs in its own process, so Agent nodes spend real tokens:

```sh
npx @beavory/cli graph list
npx @beavory/cli graph run report --input '{"topic":"solid-state batteries"}'
npx @beavory/cli graph resume report <runId> --answer '{"approved":true}'
npx @beavory/cli graph runs report --status suspended
npx @beavory/cli graph draw report -o report.mmd
```

- `run` and `resume` print each step, each `ctx.progress()` value and each node as it finishes. A suspended run prints its `runId`, each interrupt's ID and payload, and the `resume` command to answer it.
- `--answer` answers the only pending interrupt, or the one you name with `--interrupt <id>`. With several pending interrupts, pass one JSON object keyed by interrupt ID.
- `resume` and `runs` start a new process, so they need a database `storage`. Runs in memory end with the process.
- A failed run or any error exits with code 1.

Paste the Mermaid text from `draw`, or from `report.toMermaid()`, into [mermaid.live](https://mermaid.live) to see the graph. Solid arrows are fixed edges and dashed arrows are route targets.
