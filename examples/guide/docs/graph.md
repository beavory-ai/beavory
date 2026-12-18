---
title: Graphs
description: Run a multi-step workflow as a graph of Agent calls and plain TypeScript steps, with typed state, branches, parallel steps, pauses for a person and stored runs.
---

# Graphs

A graph runs a workflow as a set of steps, called nodes, that share one typed state. A node can call an Agent, run plain code or wait for a person's answer, and the edges between nodes decide what runs next. Use a graph when one Agent loop is not enough: the order of the work is yours to fix, not the model's.

`@tessar/graph` needs no Controller or Session. A node calls an Agent the same way any other code does.

## Quickstart

This graph, `report`, researches a topic with one Agent and summarizes the notes with a second one. If the notes are too thin, it goes back to research. Install the packages in a project created with `npx @tessar/cli new` (see [installation](installation.md)):

```sh
npm install @tessar/graph
```

Put each part in its own file and compose the graph at the end:

```text
src/
  state.ts          state fields and the types nodes use
  model.ts          the model the Agents share
  nodes/
    research.ts     calls an Agent and streams its text
    analyze.ts      calls an Agent and decides if the notes are enough
  routes.ts         where the graph goes after analyze
  graph.ts          new Graph(...) wiring everything together
  run.ts            runs the graph once
```

### State

Each state field has a reducer, which says how updates merge:

- `last()` replaces the value. It starts as `undefined`.
- `append()` adds one item or an array of items to a list. It starts as `[]`.
- `reduce(fn, initial)` merges the value your own way. It starts as a copy of `initial`.

`src/state.ts` declares the fields and derives the types the nodes use:

```ts
import { append, last, reduce, type NodeFn, type StateOf, type UpdateOf } from "@tessar/graph";

export const state = {
  topic: last<string>(),
  notes: append<string>(),
  rounds: reduce((total: number, added: number) => total + added, 0),
  summary: last<string>(),
  ready: last<boolean>(),
  approved: last<boolean>(),
};

export type State = StateOf<typeof state>;
export type Update = UpdateOf<typeof state>;
export type Node = NodeFn<State, Update>;
```

`State` is what a node reads, `Update` is what it returns (every field optional), and `Node` is the node function type.

### Nodes

A node receives a read-only snapshot of the state and a context, `ctx`, and returns only the fields it changes. Pass `ctx.signal` to every Agent call, so a cancelled run stops the Agent too.

The Agents share one model. `src/model.ts`:

```ts
import { OpenAIChat } from "@tessar/openai";

export const model = new OpenAIChat({
  apiKey: process.env.OPENAI_API_KEY!,
  model: process.env.OPENAI_MODEL!,
});
```

`src/nodes/research.ts` streams the Agent and forwards each piece of text with `ctx.emit()`, so a caller can show progress:

```ts
import { Agent, stream, text } from "@tessar/core";
import { model } from "../model.js";
import type { Node } from "../state.js";

const researcher = new Agent({
  id: "researcher",
  model,
  instructions: "List short, checkable facts about the topic. One fact per line.",
});

export const research: Node = async (state, ctx) => {
  const known = state.notes.length ? `\nAlready known:\n${state.notes.join("\n")}` : "";
  let notes = "";
  for await (const event of researcher.stream(`Topic: ${state.topic}${known}`, { signal: ctx.signal })) {
    if (event.type === text.delta) {
      notes += event.payload.delta;
      ctx.emit(event.payload.delta);
    }
    if (event.type === stream.error) throw new Error(event.payload.error.message);
  }
  return { notes, rounds: 1 };
};
```

`notes` is an `append()` field, so each round adds to the list. `rounds` sums, so returning `1` counts one more round.

`src/nodes/analyze.ts` waits for the whole answer with `generate()`:

```ts
import { Agent } from "@tessar/core";
import { model } from "../model.js";
import type { Node } from "../state.js";

const NEED_MORE = "NEED MORE";

const analyst = new Agent({
  id: "analyst",
  model,
  instructions: `Summarize the notes in one paragraph. If they are not enough, answer only "${NEED_MORE}".`,
});

export const analyze: Node = async (state, ctx) => {
  const result = await analyst.generate(state.notes.join("\n"), { signal: ctx.signal });
  const summary = result.output
    .flatMap((message) => message.content)
    .flatMap((part) => (part.type === "text" ? [part.text] : []))
    .join("");
  return { summary, ready: !summary.includes(NEED_MORE) };
};
```

### Routes

A route is a function that picks the next node from the state. Write it as a named, synchronous function next to the list of targets it may return. `src/routes.ts`:

```ts
import { END } from "@tessar/graph";
import type { State } from "./state.js";

const MAX_RESEARCH_ROUNDS = 3;

export const AFTER_ANALYZE = ["research", END] as const;

export function afterAnalyze(state: Readonly<State>): (typeof AFTER_ANALYZE)[number] {
  if (state.ready) return END;
  return state.rounds < MAX_RESEARCH_ROUNDS ? "research" : END;
}
```

- `END` ends the branch. The run completes when no node is left to run.
- Typing the return as `(typeof AFTER_ANALYZE)[number]` lets TypeScript check that the route returns only listed targets. At run time, a target outside the list fails the run with `GraphUnknownNode`.
- The graph does not await a route. Do slow work, such as an Agent call, in a node and store the decision in state, as `analyze` does with `ready`.

### Compose and run

`src/graph.ts` adds the nodes, then wires them:

```ts
import { Graph } from "@tessar/graph";
import { z } from "zod";
import { analyze } from "./nodes/analyze.js";
import { research } from "./nodes/research.js";
import { AFTER_ANALYZE, afterAnalyze } from "./routes.js";
import { state } from "./state.js";

export const report = new Graph({
  id: "report",
  state,
  inputSchema: z.object({ topic: z.string().min(1) }),
})
  .node("research", research)
  .node("analyze", analyze)
  .start("research")
  .edge("research", "analyze")
  .edge("analyze", afterAnalyze, AFTER_ANALYZE);
```

- `.node(name, fn)` adds a node. Add it before any edge that names it; a typo in an edge does not compile.
- `.edge(from, to)` is a fixed edge, and `.edge(from, route, targets)` is a conditional one.
- `inputSchema` is a zod schema that checks the run input. Input it rejects fails with `GraphInvalidInput`.

`src/run.ts` runs it once:

```ts
import { report } from "./graph.js";

const result = await report.run({ topic: "solid-state batteries" });
console.log(result.status, result.steps.length);
console.log(result.state.summary);
```

Build and run it:

```sh
npm run build && node --env-file=.env dist/run.js
```

It prints `completed`, the number of steps, then the summary. The graph runs in steps: all nodes that are ready run together, and their updates merge in the order you added the nodes. A loop that never ends stops after 25 steps with `GraphStepLimit`; pass `{ maxSteps }` as the second argument of `run()` to change that.

To start from one file instead, `npx @tessar/cli g graph review` writes a small graph to `src/graphs/review.ts`.

## When to use a graph

| You need | Use |
| --- | --- |
| A model that decides which tools to call, in a loop | An [Agent](agents.md) on its own |
| A conversation that continues across messages | A [Session](sessions-and-threads.md) |
| Fixed steps, branches you control, parallel checks, a person's approval, runs you can list and resume later | A graph |

A graph and an Agent work together: each node that needs a model calls an Agent.

## Run nodes in parallel

An edge to an array of nodes runs them in the same step. An edge from an array waits for all of them:

```ts
import { append, END, Graph, last } from "@tessar/graph";

const PII = /\b\d{3}-\d{2}-\d{4}\b/;
const MAX_LENGTH = 2000;

export const checks = new Graph({
  id: "checks",
  state: { text: last<string>(), findings: append<string>() },
})
  .node("checkPii", (s) => (PII.test(s.text!) ? { findings: "pii" } : {}))
  .node("checkLength", (s) => (s.text!.length > MAX_LENGTH ? { findings: "long" } : {}))
  .node("decide", () => ({}))
  .start(["checkPii", "checkLength"])
  .edge(["checkPii", "checkLength"], "decide")
  .edge("decide", END);

const result = await checks.run({ text: "Call me at 123-45-6789" });
console.log(result.state.findings); // [ "pii" ]
```

- **Fan-out.** `.start([a, b])` or `.edge(x, [a, b])` runs `a` and `b` in the same step.
- **Fan-in.** `.edge([a, b], c)` runs `c` once both have finished, however many steps each branch takes.
- **Shared fields.** Two nodes that write the same `last()` field in one step fail the run with `GraphStateConflict`. Use `append()` or `reduce()` for fields that parallel nodes share, as `findings` does.

If one node throws, the others in its step are cancelled through `ctx.signal`, and the run fails with `GraphNodeFailed`, with the node's error as `cause`.

## Stream progress

`stream()` runs the graph and yields an event as each step starts and ends, as each node finishes, and for each `ctx.emit()`:

```ts
import { report } from "./graph.js";

for await (const event of report.stream({ topic: "solid-state batteries" })) {
  if (event.type === "step.start") console.log(`\nstep ${event.step}:`, event.nodes.join(", "));
  if (event.type === "node.event") process.stdout.write(String(event.data));
  if (event.type === "graph.suspended") console.log(event.result.interrupts);
}
```

- The last event is `graph.completed` or `graph.suspended`, each with the same `result` that `run()` returns.
- Bad input or wiring throws when you call `stream()`. A failure during the run rejects the `for await` loop.
- Breaking out of the loop aborts the running nodes. Pass `{ signal }` to cancel from elsewhere.

## Wait for a person

A node pauses the run by returning `ctx.suspend(definition, payload)`. The definition says what the answer looks like and how it becomes a state update. Add an approval step to `report`. `src/approval.ts`:

```ts
import { defineNodeInterruption } from "@tessar/graph";
import { z } from "zod";

export const approval = defineNodeInterruption({
  id: "report:approve",
  version: 1,
  responseSchema: z.object({ approved: z.boolean() }),
  resolve: (answer) => ({ approved: answer.approved }),
});
```

`src/nodes/approve.ts` sends the summary as the payload, which must be JSON:

```ts
import { approval } from "../approval.js";
import type { Node } from "../state.js";

export const approve: Node = (state, ctx) => ctx.suspend(approval, { summary: state.summary ?? "" });
```

In `src/routes.ts`, send a ready summary to `approve` instead of ending:

```ts
export const AFTER_ANALYZE = ["approve", "research", END] as const;

export function afterAnalyze(state: Readonly<State>): (typeof AFTER_ANALYZE)[number] {
  if (state.ready) return "approve";
  return state.rounds < MAX_RESEARCH_ROUNDS ? "research" : END;
}
```

In `src/graph.ts`, add the node, register the interruption and end after it (import `END` from `@tessar/graph`):

```ts
  .node("research", research)
  .node("analyze", analyze)
  .node("approve", approve)
  .interruption(approval)
  .start("research")
  .edge("research", "analyze")
  .edge("analyze", afterAnalyze, AFTER_ANALYZE)
  .edge("approve", END);
```

Now `run()` resolves with `status: "suspended"`. Answer each interrupt by its id with `resume()`:

```ts
import { report } from "./graph.js";

const paused = await report.run({ topic: "solid-state batteries" });
if (paused.status === "suspended") {
  const [interrupt] = paused.interrupts; // { id: "2:approve", node: "approve", interruption, payload }
  const done = await report.resume(paused.checkpoint, { [interrupt!.id]: { approved: true } });
  console.log(done.status, done.state.approved); // "completed" true
}
```

- **The node does not run again.** `responseSchema` parses the answer and `resolve` turns it into the node's update. Put work that must happen after the answer in the next node, so it runs once.
- **Every interrupt needs an answer.** A missing answer, an unknown id or an answer that fails the schema throws `GraphInvalidResume` before anything runs.
- **Keep checkpoints on the server.** A checkpoint is plain JSON that holds the whole state. Anyone who can edit it can change the state, so never accept one from a client. A graph store (next section) keeps it for you.

## Store runs

`runGraph()` and `resumeGraph()` run a graph and save it in a `GraphStore` after every step. The checkpoint stays in the store, and a second resume of the same run is rejected with `GraphRunConflict`:

```ts
import { MemoryGraphStore, resumeGraph, runGraph } from "@tessar/graph";
import { report } from "./graph.js";

const store = new MemoryGraphStore();
const scope = { userId: "u1" };

let runId = "";
for await (const event of runGraph(store, report, { topic: "solid-state batteries" }, { scope })) {
  if (event.type === "run.start") runId = event.runId;
  if (event.type === "graph.failed") console.error(event.error.message);
}

const run = await store.get("report", runId, { scope });
if (run?.status === "suspended") {
  const answers = { [run.interrupts[0]!.id]: { approved: true } };
  for await (const event of resumeGraph(store, report, runId, answers, { scope })) {
    if (event.type === "graph.completed") console.log(event.result.state.approved);
  }
}
```

- Both start with a `run.start` event that carries the `runId`, then send the events of `stream()`.
- A failed run is stored with its error, and the stream ends with `graph.failed` instead of throwing.
- `scope` is stored with the run. `get()`, `list()` and `resumeGraph()` find the run only in a matching scope.

`MemoryGraphStore` loses its runs when the process exits. To keep them, use the graph store of a database package:

```ts
import Database from "libsql";
import { createLibsqlGraphStore } from "@tessar/libsql/graph";

const database = new Database("./graph.db");
export const store = await createLibsqlGraphStore({ database });
```

It creates its tables the first time it opens. You own the connection: `store.close()` leaves it open. PostgreSQL and MongoDB have the same kind of store; see [Database stores](../reference/graph.md#database-stores).

## Serve graphs over HTTP

Register each graph with its store on the `Tessar` runtime of [`@tessar/server`](server/index.md). `src/index.ts`:

```ts
import { Tessar } from "@tessar/server";
import { report } from "./graph.js";
import { store } from "./libsql-store.js";

export default new Tessar({ graphs: [{ graph: report, store }] });
```

This adds `/api/graphs` routes to run, stream, list, resume and delete runs, in the caller's scope. Clients see a run's interrupts, never its checkpoint. From [`@tessar/client`](client.md):

```ts
import { TessarClient } from "@tessar/client";

const client = new TessarClient({ baseURL: "http://127.0.0.1:4117" });
const graph = client.getGraph("report");

const run = await graph.run({ topic: "solid-state batteries" });
if (run.status === "suspended") {
  const done = await graph.runs.get(run.runId).resume({ [run.interrupts[0]!.id]: { approved: true } });
  console.log(done.status, done.state);
}
```

- A failed run is a result: it answers 200 with `status: "failed"`.
- A client that disconnects does not cancel the run. It finishes and is stored.
- `tessar.shutdown()` cancels runs still in progress and stores them as `cancelled`. It never closes your stores.

## Run graphs from the CLI

The CLI loads the default `Tessar` export of `src/index.ts` and runs its graphs in this process, so Agent nodes spend real tokens:

```sh
npx @tessar/cli graph run report --input '{"topic":"solid-state batteries"}'
npx @tessar/cli graph resume report <runId> --answer '{"approved":true}'
npx @tessar/cli graph draw report -o report.mmd
```

A suspended run prints its `runId` and the `resume` command to answer it. `resume` and `runs` start a new process, so they need a database store; runs in `MemoryGraphStore` end with the process. Paste the Mermaid text from `draw`, or from `report.toMermaid()`, into [mermaid.live](https://mermaid.live) to see the graph: solid arrows are fixed edges, dashed arrows are routes.

## Next steps

| Goal | Start here |
| --- | --- |
| Give a node's Agent tools | [Tools](tools.md) |
| Keep runs in PostgreSQL or MongoDB | [Database stores](../reference/graph.md#database-stores), [Persist conversations](../integrations/storage.md) |
| Serve graphs beside your Agents | [Serve agents over HTTP](server/index.md) |
| Call graphs from a browser or another service | [Client](client.md) |
| Every CLI command and flag | [CLI reference](../reference/graph.md#cli) |
| Write your own `GraphStore` | [GraphStore](../reference/graph.md#graphstore) and its conformance suite |

The [`@tessar/graph` reference](../reference/graph.md) lists every export, event, store status and error code.
