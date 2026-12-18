---
title: Graphs
description: Wire Agents and plain TypeScript steps into a graph with typed state, branches, parallel steps and pauses for a person, then store each run with @tessar/graph.
---

# Graphs

Goal: run a business workflow as a graph of steps. Some steps call an Agent, others are plain code, and a step can wait for a person's answer.

Prerequisites: Node.js 24.22.1 or newer. A graph needs no Agent, Controller or Session; a step calls them the same way any code does.

This page builds one graph, `report`: an Agent researches a topic, a second Agent summarizes the notes, a route sends the graph back to research when the notes are thin, and a person approves the summary. Every export is listed in the [`@tessar/graph` reference](../reference/graph.md).

## 1. Install

```sh
npm install @tessar/core @tessar/graph @tessar/openai zod
```

## 2. Define a graph

Write each part on its own, then compose the graph at the end:

```text
src/
  state.ts          state fields and the types nodes use
  model.ts          the model the Agents share
  nodes/
    research.ts     calls an Agent and streams its text
    analyze.ts      calls an Agent and decides if the notes are enough
    approve.ts      waits for a person (section 5)
  approval.ts       what the person answers (section 5)
  routes.ts         where the graph goes after analyze
  graph.ts          new Graph(...) wiring everything together
```

To start from a single file instead, run `npx @tessar/cli g graph review`. It writes a small graph to `src/graphs/review.ts`, and prints the line that registers it in `src/index.ts`.

### State

Each state field has a reducer that says how updates merge:

- `last()` replaces the value. It starts as `undefined`.
- `append()` adds one item or an array of items to a list. It starts as `[]`.
- `reduce(fn, initial)` merges the value your own way. It starts as a copy of `initial`.

Derive the types from the state object and export them for the nodes. `src/state.ts`:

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

- `State` is what a node reads: `topic` is `string | undefined`, `notes` is `string[]`, `rounds` is `number`.
- `Update` is what a node returns: every field is optional, and an `append()` field takes one item or an array.
- `Node` is the node function type: `(state, ctx) => Update | void | Suspend`, sync or async.

### Nodes

A node receives a read-only snapshot of the state and a context `ctx`, and returns the fields it changes:

- A field set to `undefined` is not a write. Returning nothing changes nothing.
- An update that is not an object, such as an array or a string, fails the run with `GraphInvalidUpdate`. So does a field that is not in the state.
- `ctx.signal` aborts when the run is cancelled or a sibling node fails. Pass it to every Agent call.
- `ctx.emit(data)` sends live data to the stream as a `node.event`.

The Agents share one model. `src/model.ts`:

```ts
import { OpenAIChat } from "@tessar/openai";

export const model = new OpenAIChat({
  apiKey: process.env.OPENAI_API_KEY!,
  model: process.env.OPENAI_MODEL!,
});
```

`src/nodes/research.ts` streams the Agent and forwards each text delta:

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

`notes` is an `append()` field, so each round adds to the list. `rounds` is a `reduce()` field that sums, so returning `1` counts one more round.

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

A route picks the next node from the state. Write it as a named, pure, synchronous function next to the list of targets it may return. `src/routes.ts`:

```ts
import { END } from "@tessar/graph";
import type { State } from "./state.js";

const MAX_RESEARCH_ROUNDS = 3;

export const AFTER_ANALYZE = ["approve", "research", END] as const;

export function afterAnalyze(state: Readonly<State>): (typeof AFTER_ANALYZE)[number] {
  if (state.ready) return "approve";
  return state.rounds < MAX_RESEARCH_ROUNDS ? "research" : END;
}
```

How routes run:

- **When.** A route runs after its node's step, on the state with that step's updates merged.
- **What it returns.** One target, or an array of targets to fan out. `END` ends that branch.
- **The target list.** The graph needs every target the route may return. It checks the route against the list while it runs, and `toMermaid()` draws each one as a dashed arrow. Typing the return as `(typeof AFTER_ANALYZE)[number]` makes TypeScript check it too.
- **A target outside the list** fails the run with `GraphUnknownNode`.
- **A route that throws** fails the run with `GraphNodeFailed`. The error's `details` are `{ node, phase: "route", ... }`, and its `cause` is what the route threw.
- **Keep it synchronous.** The graph does not await a route, so return a value, not a Promise. Do slow work, such as an Agent call, in a node and store the decision in state, as `analyze` does with `ready`.

### Compose the graph

`src/graph.ts` registers the nodes, then wires them:

```ts
import { END, Graph } from "@tessar/graph";
import { z } from "zod";
import { approval } from "./approval.js";
import { analyze } from "./nodes/analyze.js";
import { approve } from "./nodes/approve.js";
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
  .node("approve", approve)
  .interruption(approval)
  .start("research")
  .edge("research", "analyze")
  .edge("analyze", afterAnalyze, AFTER_ANALYZE)
  .edge("approve", END);
```

- `.node(name, fn)` adds a node. Add a node before any edge that names it.
- `.start(name)` or `.start([a, b])` sets the first step.
- `.edge(from, to)` is a fixed edge; `.edge(from, [a, b])` fans out; `.edge(from, END)` ends the branch.
- `.edge(from, route, targets)` is a conditional edge.
- `.interruption(definition)` registers what a node may wait for (section 5).

Node names are checked by TypeScript, so a typo in an edge does not compile. The graph also checks its wiring when a run starts, before any node runs: no start, an edge to an unknown node, or a node with no outgoing edge fails with `GraphInvalid`.

## 3. How the graph runs

- **Steps.** It runs in steps. Every node that is ready runs at the same time on the same state. Their updates then merge in the order the nodes were added with `.node()`, so the result never depends on which node finished first.
- **Failures.** The first node that throws cancels its siblings through `ctx.signal` and fails the run with `GraphNodeFailed`, with its original error as `cause`.
- **Loops.** An edge or a route may point back to an earlier node, as `afterAnalyze` does. `maxSteps` (default 25) stops a runaway loop with `GraphStepLimit`. Pass it per run: `report.run(input, { maxSteps: 10 })`.
- **Input.** The input fields are set directly, without reducers; the other fields start from their reducer. `inputSchema` is a zod schema that parses the input first. Input it rejects fails with `GraphInvalidInput`, and `describe()` returns its JSON Schema. A schema JSON Schema cannot represent, such as `z.date()`, fails with `InvalidConfiguration` when the graph is created. Without a schema, input is still checked: it must be an object of known fields with JSON values, and an `append()` field must be an array.

### Run nodes in parallel

An edge to an array of nodes runs them in the same step, and a fan-in waits for all of them:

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

- **Fan-out.** `start(["checkPii", "checkLength"])` runs both in the first step. `.edge("a", ["b", "c"])` does the same later in the graph.
- **Fan-in.** `edge(["checkPii", "checkLength"], "decide")` waits until both sources have finished, however many steps each branch takes. A fan-in needs at least two sources. A run that ends while a fan-in still waits for a source fails with `GraphJoinIncomplete`.
- **Write conflicts.** Two nodes that write the same `last()` field in one step fail the run with `GraphStateConflict`. Use `append()` or `reduce()` for fields that parallel nodes share, as `findings` does here.

## 4. Run and stream

```ts
import { report } from "./graph.js";

const result = await report.run({ topic: "solid-state batteries" });
console.log(result.status); // "suspended": approve waits for a person

for await (const event of report.stream({ topic: "solid-state batteries" })) {
  if (event.type === "step.start") console.log(`step ${event.step}:`, event.nodes.join(", "));
  if (event.type === "node.event") process.stdout.write(String(event.data));
  if (event.type === "graph.suspended") console.log(event.result.interrupts);
}
```

`run()` resolves with the result: `status`, `state` and `steps`, plus `interrupts` and `checkpoint` when it is `suspended`. `stream()` yields these events, in this order for each step:

1. `step.start` with `step` and the `nodes` that run;
2. `node.event` for each `ctx.emit(data)`, and `node.end` with a node's `update` as each node finishes;
3. `step.end` with the merged `state`.

The last event is `graph.completed` or `graph.suspended`, each with the `result`.

- **On suspend.** The step that paused has `step.start` and a `node.end` for each node that returned an update, then `graph.suspended`. It has no `step.end`: its updates are kept in the checkpoint, not merged.
- **On resume.** The paused step has no new `step.start`. Each answered node sends `node.end` with the update from its answer, then the step's `step.end`, and the run continues with the next steps. Nodes that finished before the pause do not send `node.end` again.
- **Errors.** `stream()` checks the input, the wiring and `maxSteps` when you call it, and throws before it returns. A failure during the run rejects the `for await` loop. `run()` rejects with the same errors.
- **Stopping.** Breaking out of the loop aborts the running nodes. Pass `signal` in the options to cancel a run from outside.

## 5. Wait for a person

A node suspends the graph by returning `ctx.suspend(definition, payload)`. Define what the answer looks like, and how the answer becomes a state update. `src/approval.ts`:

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

The graph registers it with `.interruption(approval)` (section 2). A node that suspends with an interruption the graph did not register fails the run with `GraphInvalid`. Answer the interrupt with `resume()`:

```ts
const paused = await report.run({ topic: "solid-state batteries" });
if (paused.status === "suspended") {
  const [interrupt] = paused.interrupts; // { id: "2:approve", node: "approve", interruption, payload }
  const done = await report.resume(paused.checkpoint, { [interrupt!.id]: { approved: true } });
  console.log(done.status, done.state.approved); // "completed" true
}
```

How resuming works:

- **The node does not run again.** The answer is parsed with `responseSchema`, a zod schema, then `resolve` turns it into that node's update, and the graph continues.
- **Interrupt ids.** An interrupt's id is `<step>:<node>`. `resume()` needs an answer for every pending interrupt, keyed by id.
- **Bad answers.** A missing answer, an unknown id or an answer that fails `responseSchema` throws `GraphInvalidResume` before anything runs.
- **Side effects happen once.** Code that must run after the answer belongs in the next node, so side effects never run twice.
- **Parallel steps.** If other nodes ran in the same step, their results are kept in the checkpoint.

A checkpoint is plain JSON that holds the whole state. Store it yourself, or use a store (next section). Never accept a checkpoint from a client: anyone who can edit it can change the state.

## 6. Store runs

`runGraph` and `resumeGraph` save each run in a `GraphStore`:

- they save after every step;
- they keep the checkpoint on the server side;
- they reject a second resume of the same run with `GraphRunConflict`.

`MemoryGraphStore` keeps runs in memory, for tests and development.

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
  for await (const event of resumeGraph(store, report, runId, { [run.interrupts[0]!.id]: { approved: true } }, { scope }))
    if (event.type === "graph.completed") console.log(event.result.state.approved);
}
```

Both send `run.start` with the `runId` first, then the graph events of section 4.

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
- **Cancelling.** A run whose `signal` aborts, or whose stream you stop reading, is stored as `cancelled`. An abort is then rethrown.
- **Outcomes the store refuses.** If the store cannot save a run's final state or checkpoint, for example one larger than the database accepts, the run is stored as `failed` with the store's error. If the store cannot save even that, the error is thrown and the run stays `running`.
- **Rejected starts.** Bad input, wiring or `maxSteps` throws before a run is created. A resume is checked before the run is claimed.
- **Bad answers.** An answer that fails `responseSchema` throws `GraphInvalidResume`, and the run stays `suspended` so it can be answered again.
- **Resume budget.** `maxSteps` counts steps from the beginning of the run. If the pending step is outside the budget, resume throws `GraphStepLimit` and the run stays `suspended`.

## 7. Serve graphs over HTTP

Register each graph with its store on the `Tessar` runtime:

```ts
import { Tessar } from "@tessar/server";

export default new Tessar({ graphs: [{ graph: report, store }] });
```

This adds `/api/graphs` routes: run or stream a graph, list its runs, read a run's steps, resume and delete. Runs are created and read in the caller's scope. The [HTTP API reference](../reference/http-api.md#graphs) lists every route.

- **Checkpoints stay on the server.** Clients see a run's `interrupts` and answer them by id.
- **A failed run is a result.** It answers 200 with `status: "failed"`, and a stream ends with `graph.failed`.
- **Disconnecting does not cancel a run.** It finishes and is stored. `Tessar.shutdown()` cancels runs still in progress and waits until they are stored as `cancelled`. It never closes your stores.

From a client:

```ts
import { TessarClient } from "@tessar/client";

const client = new TessarClient({ baseURL: "http://localhost:4117" });
const run = await client.getGraph("report").run({ topic: "solid-state batteries" });
if (run.status === "suspended")
  await client.getGraph("report").runs.get(run.runId).resume({ [run.interrupts[0]!.id]: { approved: true } });
```

## 8. Run graphs from the CLI

The CLI loads the default `Tessar` export of `src/index.ts` and runs its registered graphs in-process:

```sh
npx @tessar/cli graph list
npx @tessar/cli graph run report --input '{"topic":"solid-state batteries"}'
npx @tessar/cli graph resume report <runId> --answer '{"approved":true}'
npx @tessar/cli graph runs report --status suspended
npx @tessar/cli graph draw report -o report.mmd
```

- **Live output.** `run` and `resume` print each step and node as it runs. A suspended run prints its `runId`, each interrupt's id and payload, and the `resume` command to answer it.
- **Answers.** `--answer` applies to the single pending interrupt; `--interrupt <id>` names it explicitly. A resume answers every pending interrupt, so with several, pass one JSON object keyed by interrupt id.
- **Real side effects.** Graphs run in-process, so Agent nodes spend real tokens.
- **A persistent store.** `resume` and `runs` run in a new process, so they need a persistent `GraphStore`. Runs in `MemoryGraphStore` end with the process.
- **Exit codes.** A failed run or an error exits with 1.

## 9. Check it works

Save the run code of section 4 as `src/run.ts`, add `console.log(report.toMermaid())`, and run it:

```sh
npx tsx src/run.ts
```

Paste the Mermaid output into a Markdown file or [mermaid.live](https://mermaid.live) to see the graph. Solid arrows are fixed edges, and dashed arrows are conditional routes.

## Next steps

- The [`@tessar/graph` reference](../reference/graph.md) lists every export, event and error code.
- [Agents](agents.md) explains what a node can call.
- [Persist conversations](../integrations/storage.md) covers the database backends.
- [Call a server from a client](client.md) covers the rest of `@tessar/client`.
- The [package README](../../../packages/graph/README.md) documents the store contract and its conformance suite.
