---
title: Graphs
description: Wire Agents and plain TypeScript steps into a graph with typed state, branches, parallel steps and pauses for a person, then store each run with @tessar/graph.
---

# Graphs

Goal: run a business workflow as a graph of steps. Some steps call an Agent, others are plain code, and a step can wait for a person's answer.

Prerequisites: Node.js 24.22.1 or newer. A graph needs no Agent, Controller or Session; a step calls them the same way any code does.

## 1. Install

```sh
npm install @tessar/core @tessar/graph zod
```

## 2. Define a graph

A graph has typed state, nodes and edges. Each state field has a reducer that says how updates merge:

- `last()` replaces the value;
- `append()` adds to a list;
- `reduce(fn, initial)` merges the value your own way.

To start from a file, run `npx @tessar/cli g graph review`. It writes a small graph to `src/graphs/review.ts`, and prints the line that registers it in `src/index.ts`.

A node is an async function. It receives the state and returns the fields it changes. A field set to `undefined` is not a write, and an update that is not an object fails the run with `GraphInvalidUpdate`. Save as `review.ts`:

```ts
import { append, END, Graph, last } from "@tessar/graph";

const PII = /\b\d{3}-\d{2}-\d{4}\b/;

export const review = new Graph({
  id: "review",
  state: {
    text: last<string>(),
    findings: append<string>(),
    route: last<"human" | "auto">(),
  },
})
  .node("checkPii", (s) => (PII.test(s.text!) ? { findings: "pii" } : {}))
  .node("checkLength", (s) => (s.text!.length > 2000 ? { findings: "long" } : {}))
  .node("decide", (s) => ({ route: s.findings.length ? "human" : "auto" }))
  .node("publish", () => ({}))
  .edge(["checkPii", "checkLength"], "decide")
  .edge("decide", (s) => (s.route === "auto" ? "publish" : END), ["publish", END])
  .edge("publish", END)
  .start(["checkPii", "checkLength"]);
```

How the graph runs:

- **Steps.** It runs in steps. Every node that is ready runs at the same time on the same state. Their updates then merge in the order the nodes were defined, so the result never depends on which node finished first.
- **Fan-out.** An edge to an array of nodes runs those nodes in parallel. `start(["checkPii", "checkLength"])` does the same for the first step.
- **Fan-in.** `edge(["checkPii", "checkLength"], "decide")` waits until both sources have finished, however many steps each branch takes.
- **Conditional edges.** A conditional edge lists every node it may route to, here `["publish", END]`. The list lets the graph check the route while it runs and draw it.
- **Input.** Pass `inputSchema`, a zod schema such as `z.object({ text: z.string().min(1) })`, to validate run input. Input it rejects fails with `GraphInvalidInput`, and `describe()` returns its JSON Schema. A schema JSON Schema cannot represent, such as `z.date()`, fails with `InvalidConfiguration` when the graph is created.
- **Loops.** An edge may point back to an earlier node. `maxSteps` (default 25) stops a runaway loop.
- **Name checks.** Node names are checked by TypeScript, so a typo in an edge does not compile.
- **Write conflicts.** Two nodes that write the same `last()` field in one step fail the run with `GraphStateConflict`. Use `append()` or `reduce()` for fields that parallel nodes share.

To call an Agent, call it inside a node:

```ts
.node("summarize", async (s, ctx) => {
  const result = await agent.generate(s.text!, { signal: ctx.signal });
  const summary = result.output
    .flatMap(message => message.content)
    .flatMap(part => (part.type === "text" ? [part.text] : []))
    .join("");
  return { findings: [summary] };
})
```

## 3. Run and stream

```ts
const result = await review.run({ text: "Call me at 123-45-6789" });
console.log(result.status, result.state.findings); // "completed" [ "pii" ]

for await (const event of review.stream({ text: "Short note" })) {
  console.log(event.type);
}
```

`stream()` yields these events:

- `step.start`
- `node.end`
- `node.event`
- `step.end`
- finally `graph.completed` or `graph.suspended`

A node can forward live data, such as an Agent's stream events, with `ctx.emit(data)`. It arrives as `node.event`. The first node that throws cancels its siblings and fails the run with `GraphNodeFailed` and its original error as `cause`.

## 4. Wait for a person

A node suspends the graph by returning `ctx.suspend(...)`. Define what the answer looks like, and how the answer becomes a state update:

```ts
import { defineNodeInterruption } from "@tessar/graph";
import { z } from "zod";

const approval = defineNodeInterruption({
  id: "review:approve",
  version: 1,
  responseSchema: z.object({ ok: z.boolean() }),
  resolve: (answer) => ({ route: answer.ok ? "auto" : "human" }),
});

graph
  .node("approve", (s, ctx) => ctx.suspend(approval, { findings: s.findings }))
  .interruption(approval);

const paused = await graph.run(input);
if (paused.status === "suspended") {
  const [interrupt] = paused.interrupts; // { id: "2:approve", node: "approve", payload: {...} }
  const done = await graph.resume(paused.checkpoint, { [interrupt.id]: { ok: true } });
}
```

How resuming works:

- **The node does not run again.** The answer is parsed with `responseSchema`, a zod schema, then `resolve` turns it into that node's update, and the graph continues.
- **Side effects happen once.** Code that must run after the answer belongs in the next node, so side effects never run twice.
- **Parallel steps.** If other nodes ran in the same step, their results are kept in the checkpoint.

A checkpoint is plain JSON that holds the whole state. Store it yourself, or use a store (next section). Never accept a checkpoint from a client: anyone who can edit it can change the state.

## 5. Store runs

`runGraph` and `resumeGraph` save each run in a `GraphStore`:

- they save after every step;
- they keep the checkpoint on the server side;
- they reject a second resume of the same run.

`MemoryGraphStore` keeps runs in memory, for tests and development.

```ts
import { MemoryGraphStore, resumeGraph, runGraph } from "@tessar/graph";

const store = new MemoryGraphStore();
let runId = "";
for await (const event of runGraph(store, review, { text }, { scope: { userId: "u1" } })) {
  if (event.type === "run.start") runId = event.runId;
}
const run = await store.get("review", runId, { scope: { userId: "u1" } });
```

To keep runs in a database, use the graph store of a database package. It creates its own `tessar_graph_runs` and `tessar_graph_steps` tables the first time it opens:

```ts
import Database from "libsql";
import { createLibsqlGraphStore } from "@tessar/libsql/graph";

const database = new Database("./graph.db");
const store = await createLibsqlGraphStore({ database });
```

For PostgreSQL use `createPostgresqlGraphStore({ pool, schema })` from `@tessar/postgresql/graph`; for MongoDB, `createMongoDBGraphStore({ database, namespace })` from `@tessar/mongodb/graph`. Each takes the same connection options as the package's storage backend. You own the connection: `store.close()` leaves it open. Install `@tessar/graph` beside the database package; it is an optional peer dependency.

What the store records:

- **Statuses.** A run is `running`, `suspended`, `completed`, `failed` or `cancelled`.
- **Failures.** A failed run is stored with its error, and the stream ends with a `graph.failed` event instead of throwing.
- **Outcomes the store refuses.** If the store cannot save a run's final state or checkpoint, for example one larger than the database accepts, the run is stored as `failed` with the store's error. If the store cannot save even that, the error is thrown and the run stays `running`.
- **Bad answers.** An answer that fails `responseSchema` throws `GraphInvalidResume`, and the run stays `suspended` so it can be answered again.
- **Resume budget.** `maxSteps` counts steps from the beginning of the run. If the pending step is outside the budget, resume throws `GraphStepLimit` and the run stays `suspended`.

## 6. Serve graphs over HTTP

Register each graph with its store on the `Tessar` runtime:

```ts
import { Tessar } from "@tessar/server";

export default new Tessar({ graphs: [{ graph: review, store }] });
```

This adds `/api/graphs` routes: run or stream a graph, list its runs, read a run's steps, resume and delete. Runs are created and read in the caller's scope. The [HTTP API reference](../reference/http-api.md#graphs) lists every route.

- **Checkpoints stay on the server.** Clients see a run's `interrupts` and answer them by id.
- **A failed run is a result.** It answers 200 with `status: "failed"`, and a stream ends with `graph.failed`.
- **Disconnecting does not cancel a run.** It finishes and is stored. `Tessar.shutdown()` cancels runs still in progress and waits until they are stored as `cancelled`. It never closes your stores.

From a client:

```ts
import { TessarClient } from "@tessar/client";

const client = new TessarClient({ baseURL: "http://localhost:4117" });
const run = await client.getGraph("review").run({ text });
if (run.status === "suspended")
  await client.getGraph("review").runs.get(run.runId).resume({ [run.interrupts[0]!.id]: { ok: true } });
```

## 7. Run graphs from the CLI

The CLI loads the default `Tessar` export of `src/index.ts` and runs its registered graphs in-process:

```sh
npx @tessar/cli graph list
npx @tessar/cli graph run review --input '{"text":"Refund order 42"}'
npx @tessar/cli graph resume review <runId> --answer '{"ok":true}'
npx @tessar/cli graph runs review --status suspended
npx @tessar/cli graph draw review -o review.mmd
```

- **Live output.** `run` and `resume` print each step and node as it runs. A suspended run prints its `runId`, each interrupt's id and payload, and the `resume` command to answer it.
- **Answers.** `--answer` applies to the single pending interrupt; `--interrupt <id>` names it explicitly. A resume answers every pending interrupt, so with several, pass one JSON object keyed by interrupt id.
- **Real side effects.** Graphs run in-process, so Agent nodes spend real tokens.
- **A persistent store.** `resume` and `runs` run in a new process, so they need a persistent `GraphStore`. Runs in `MemoryGraphStore` end with the process.
- **Exit codes.** A failed run or an error exits with 1.

## 8. Check it works

```sh
npx tsx review.ts
```

Print `review.toMermaid()` and paste the output into a Markdown file or [mermaid.live](https://mermaid.live) to see the graph. Solid arrows are fixed edges, and dashed arrows are conditional routes.

## Next steps

- [Agents](agents.md) explains what a node can call.
- [Persist conversations](../integrations/storage.md) covers the database backends.
- [Call a server from a client](client.md) covers the rest of `@tessar/client`.
- The [package README](../../../packages/graph/README.md) documents the store contract and its conformance suite.
