---
title: Graphs
description: Run a multi-step workflow as a graph of Agent calls and plain TypeScript steps, with typed state, branches, loops, parallel steps, pauses for a person and stored runs.
---

# Graphs

A graph runs a workflow as a set of steps, called nodes, that share one typed state. A node can call an Agent, run plain TypeScript or wait for a person's answer. Edges and routes between the nodes decide what runs next, so the order of the work is fixed in your code instead of being left to a model.

`@tessar/graph` needs no Controller or Session. A node calls an Agent the same way any other code does. You can run a graph in a script, store its runs in a database, serve it over HTTP and run it from the CLI.

## Quickstart

This graph, `report`, researches a topic with one Agent and summarizes the notes with a second one. If the notes are too thin, it goes back to research. Install the package in a project created with `npx @tessar/cli new` (see [Installation](installation.md)):

```sh
npm install @tessar/graph
```

Put each part in its own file, then compose the graph at the end:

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

The state lists every field the nodes share. Each field has a reducer, which says how a node's update merges into it. Derive the types the nodes use from the same object:

```ts
// src/state.ts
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

The two Agents share one model:

```ts
// src/model.ts
import { OpenAIChat } from "@tessar/openai";

export const model = new OpenAIChat({
  apiKey: process.env.OPENAI_API_KEY!,
  model: process.env.OPENAI_MODEL!,
});
```

The `research` node streams its Agent and forwards each piece of text with `ctx.progress()`, so a caller can show progress while it runs:

```ts
// src/nodes/research.ts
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
      ctx.progress(event.payload.delta);
    }
    if (event.type === stream.error) throw new Error(event.payload.error.message);
    if (event.type === stream.end && event.payload.error) throw new Error(event.payload.error.message);
  }
  return { notes, rounds: 1 };
};
```

The `analyze` node waits for the whole answer with `generate()` and turns it into two fields, the summary and a yes-or-no decision:

```ts
// src/nodes/analyze.ts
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
  if (result.status !== "completed") throw new Error(`analyst ${result.status}: ${result.error?.message ?? ""}`);
  const summary = result.messages
    .flatMap((message) => message.content)
    .flatMap((part) => (part.type === "text" ? [part.text] : []))
    .join("");
  return { summary, ready: !summary.includes(NEED_MORE) };
};
```

A route reads that decision and picks the next node. Keep it next to the list of targets it may return:

```ts
// src/routes.ts
import { END } from "@tessar/graph";
import type { State } from "./state.js";

const MAX_RESEARCH_ROUNDS = 3;

export const AFTER_ANALYZE = ["research", END] as const;

export function afterAnalyze(state: Readonly<State>): (typeof AFTER_ANALYZE)[number] {
  if (state.ready) return END;
  return state.rounds < MAX_RESEARCH_ROUNDS ? "research" : END;
}
```

`src/graph.ts` adds the nodes, then wires them:

```ts
// src/graph.ts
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

`src/run.ts` runs it once:

```ts
// src/run.ts
import { report } from "./graph.js";

const result = await report.run({ topic: "solid-state batteries" });
console.log(result.status, result.steps.map((step) => step.nodes.join(", ")));
console.log(result.state.summary);
```

Build and run it:

```sh
npm run build && node --env-file=.env dist/run.js
```

Here is what happens:

1. `run()` checks the input against `inputSchema`, then sets `topic`. Every other field starts at its reducer's initial value: `notes` is `[]`, `rounds` is `0`, the `last()` fields are `undefined`.
2. Step 0 runs `research`. Its update `{ notes: "…", rounds: 1 }` merges into the state: `notes` gets one item and `rounds` becomes `1`.
3. The fixed edge sends the run to `analyze` in step 1. It writes `summary` and `ready`.
4. `afterAnalyze` runs on the merged state. If `ready` is true it returns `END`, no node is left to run, and the run completes. If not, step 2 runs `research` again with the notes it already has, and so on, for up to three rounds.

A run where the analyst asked for more once prints:

```text
completed [ 'research', 'analyze', 'research', 'analyze' ]
Solid-state batteries replace the liquid electrolyte with a solid one, which ...
```

`result.state` is the whole state at the end, for example `{ topic: "solid-state batteries", notes: ["…", "…"], rounds: 2, summary: "…", ready: true, approved: undefined }`.

To start from one file instead, `npx @tessar/cli g graph review` writes a small graph to `src/graphs/review.ts` and prints how to register it.

## When to use a graph

Use a graph when you know the steps and their order, and want each one to be a function you can read, test and resume. Use an Agent on its own when the model should decide what to do next.

| You need | Use |
| --- | --- |
| A model that picks tools in a loop until it is done | An [Agent](agents.md) on its own |
| A conversation that continues across messages | A [Session](sessions-and-threads.md) |
| Fixed steps, branches you decide, checks that run in parallel, a person's approval, runs you can list and resume later | A graph |

The two work together: each node that needs a model calls an Agent, and the graph decides what happens around those calls. See [Choosing the right pattern](#choosing-the-right-pattern) for more detailed comparisons.

## Core principles

### State and reducers

A graph's state is one object. You declare each field with a reducer:

| Reducer | Starts as | A node's update | Use it for |
| --- | --- | --- | --- |
| `last<T>()` | `undefined` | replaces the value | A value one node owns: a summary, a decision, an ID |
| `append<T>()` | `[]` | adds one item, or every item of an array | Lists that grow: notes, findings, a log |
| `reduce(fn, initial)` | a copy of `initial` | `fn(current, update)` | Totals, counters, merged objects |

- `StateOf<typeof state>` is the state a node reads. `UpdateOf<typeof state>` is what it returns: every field is optional, and an `append()` field takes one item or an array.
- A field set to `undefined` in an update is not a write, so `{ summary: undefined }` leaves `summary` as it was.
- The run input is set directly, without reducers. An `append()` field in the input must be an array, and it becomes the starting list.
- State must be JSON (strings, numbers, booleans, `null`, arrays and plain objects) if you [store runs](#store-runs) or [pause for a person](#wait-for-a-person). Keep Dates, class instances and functions out of it.

### Nodes return updates

A node is a function `(state, ctx) => update`, sync or async. It reads a frozen snapshot of the state and returns only the fields it changes. It never mutates the state; the graph merges the update after the step.

- Returning nothing, or `{}`, changes nothing.
- An update that is not an object, such as an array or a string, fails the run with `GraphInvalidUpdate`. So does a field that is not in the state.
- `ctx.signal` aborts when the run is cancelled or another node of the same step fails. Pass it to every Agent call and `fetch`.
- `ctx.progress(value)` sends a live JSON value to [`stream()`](#stream-progress) as a `node.progress` event. `ctx.step` is the step index, from 0.
- `ctx.suspend(definition, payload)` pauses the run for a person; see [Wait for a person](#wait-for-a-person).

### Routes are synchronous, pure functions

A route reads the state and returns the name of the next node. You pass it to `.edge(from, route, targets)` with the list of every target it may return. Write it as a named function next to that list, as `routes.ts` does:

- Typing the return as `(typeof TARGETS)[number]` lets TypeScript reject a target that is not in the list.
- The graph calls a route synchronously and does not await it. Do slow work, such as an Agent call or a database query, in a node and store the result in state. The route then only reads it, as `afterAnalyze` reads `ready`.
- Keep routes pure: no writes, no network, no randomness. A route has no way to return an update, and a pure route is a one-line test.

### Steps

A graph runs in steps. In each step, every node that is ready runs at the same time on the same snapshot. When they have all finished, their updates merge in the order you added the nodes with `.node()`, not the order they finished. The routes and edges of those nodes then pick the nodes of the next step. [How a run executes](#how-a-run-executes) walks through it in detail.

## Sequential nodes

Use a fixed edge, `.edge(from, to)`, when one node always runs after another.

```ts
import { append, END, Graph, last, reduce } from "@tessar/graph";

const state = {
  text: last<string>(),
  words: append<string>(),
  count: reduce((total: number, added: number) => total + added, 0),
};

const words = new Graph({ id: "words", state })
  .node("trim", (s) => ({ text: s.text!.trim() }))
  .node("split", (s) => {
    const parts = s.text!.split(" ");
    return { words: parts, count: parts.length };
  })
  .start("trim")
  .edge("trim", "split")
  .edge("split", END);

const result = await words.run({ text: "  hello graph world " });
```

`.start("trim")` sets the first step. Each edge adds the next one: `trim` runs in step 0, `split` in step 1, and `END` ends the run.

### Output structure

```ts
// result →
// {
//   status: "completed",
//   state: { text: "hello graph world", words: ["hello", "graph", "world"], count: 3 },
//   steps: [
//     { index: 0, nodes: ["trim"], updates: { trim: { text: "hello graph world" } },
//       state: { text: "hello graph world", words: [], count: 0 } },
//     { index: 1, nodes: ["split"], updates: { split: { words: ["hello", "graph", "world"], count: 3 } },
//       state: { text: "hello graph world", words: ["hello", "graph", "world"], count: 3 } }
//   ]
// }
```

Each entry of `steps` holds the nodes that ran, the update each one returned (as returned, so `words` is the array the node gave `append()`), and the state after the merge.

### Key points

- `split` reads the trimmed text because the update of step 0 merged before step 1 started.
- Add a node with `.node()` before any edge that names it. Node names are checked by TypeScript, so a typo in an edge does not compile.
- Every node needs an outgoing edge, even if it is only `END`. A node without one fails the run with `GraphInvalid` before anything runs.

## Conditional routes

Use a route when the next node depends on the state: an amount over a limit, a classifier's answer, a check that failed.

```ts
import { append, END, Graph, last } from "@tessar/graph";

const REVIEW_THRESHOLD = 100;
const AFTER_PRICE = ["review", "ship"] as const;

const state = { amount: last<number>(), log: append<string>() };

function afterPrice(s: Readonly<{ amount: number | undefined }>): (typeof AFTER_PRICE)[number] {
  return s.amount! > REVIEW_THRESHOLD ? "review" : "ship";
}

const order = new Graph({ id: "order", state })
  .node("price", () => ({ log: "priced" }))
  .node("review", () => ({ log: "reviewed" }))
  .node("ship", () => ({ log: "shipped" }))
  .start("price")
  .edge("price", afterPrice, AFTER_PRICE)
  .edge("review", "ship")
  .edge("ship", END);

const large = await order.run({ amount: 250 });
const small = await order.run({ amount: 40 });
```

### Output structure

```ts
// large.state → { amount: 250, log: ["priced", "reviewed", "shipped"] }
// large.steps.map((step) => step.nodes) → [["price"], ["review"], ["ship"]]
//
// small.state → { amount: 40, log: ["priced", "shipped"] }
// small.steps.map((step) => step.nodes) → [["price"], ["ship"]]
```

### Key points

- A route runs after its node's step, on the state with that step's updates merged.
- It returns one target, `END`, or an array of targets to run together in the next step. An empty array ends that branch.
- The target list is checked while the run executes. A route that returns a target outside it fails the run with `GraphUnknownNode`. `toMermaid()` and `npx @tessar/cli graph draw` draw each listed target as a dashed arrow.
- A node can have a fixed edge and a route at the same time; the next step runs the targets of both.

## Loops

A route that returns an earlier node makes a loop. Keep a counter in state and stop at a limit, as the Quickstart does with `rounds`:

```ts
import { END, Graph, last, reduce } from "@tessar/graph";

const GOOD_ENOUGH = 3;
const MAX_ATTEMPTS = 5;
const AFTER_IMPROVE = ["improve", END] as const;

const state = {
  quality: last<number>(),
  attempts: reduce((total: number, added: number) => total + added, 0),
};

function afterImprove(s: Readonly<{ quality: number | undefined; attempts: number }>): (typeof AFTER_IMPROVE)[number] {
  if (s.quality! >= GOOD_ENOUGH) return END;
  return s.attempts < MAX_ATTEMPTS ? "improve" : END;
}

const draft = new Graph({ id: "draft", state })
  .node("improve", (s) => ({ quality: (s.quality ?? 0) + 1, attempts: 1 }))
  .start("improve")
  .edge("improve", afterImprove, AFTER_IMPROVE);

const result = await draft.run({});
```

### Output structure

```ts
// result.state → { quality: 3, attempts: 3 }
// result.steps.map((step) => step.nodes) → [["improve"], ["improve"], ["improve"]]
```

### Key points

- Each pass through the loop is a new step, with its own entry in `steps`.
- A loop that never ends stops when the run reaches `maxSteps` steps, 25 by default, and fails with `GraphStepLimit`. Pass `{ maxSteps }` in the options of `run()`, `stream()` or `resume()` to change it. The limit counts every step of the run, including the ones before a resume.
- Use your own counter for the normal exit, as `afterImprove` does with `MAX_ATTEMPTS`, and keep `maxSteps` as the safety net. A run that hits the step limit fails; a route that returns `END` completes.

## Parallel nodes

An edge to an array of nodes runs them in the same step. An edge from an array, called a fan-in, waits for all of them:

```ts
import { append, END, Graph, last } from "@tessar/graph";

const PII = /\b\d{3}-\d{2}-\d{4}\b/;
const MAX_LENGTH = 2000;

const checks = new Graph({
  id: "checks",
  state: { text: last<string>(), findings: append<string>(), verdict: last<string>() },
})
  .node("checkPii", (s) => (PII.test(s.text!) ? { findings: "pii" } : {}))
  .node("checkLength", (s) => (s.text!.length > MAX_LENGTH ? { findings: "long" } : {}))
  .node("decide", (s) => ({ verdict: s.findings.length ? "reject" : "accept" }))
  .start(["checkPii", "checkLength"])
  .edge(["checkPii", "checkLength"], "decide")
  .edge("decide", END);

const result = await checks.run({ text: "Call me at 123-45-6789" });
```

### Output structure

```ts
// result.state → { text: "Call me at 123-45-6789", findings: ["pii"], verdict: "reject" }
// result.steps.map((step) => step.nodes) → [["checkPii", "checkLength"], ["decide"]]
```

### Key points

- **Fan-out.** `.start([a, b])`, `.edge(x, [a, b])` or a route that returns `[a, b]` runs `a` and `b` in the same step. They read the same snapshot, so neither sees the other's update.
- **Fan-in.** `.edge([a, b], c)` runs `c` once both have finished, however many steps each branch takes. A fan-in needs at least two sources. A run that ends while a fan-in still waits for a source fails with `GraphJoinIncomplete`.
- **Shared fields.** Two nodes that write the same `last()` field in one step fail the run with `GraphStateConflict`. Use `append()` or `reduce()` for fields that parallel nodes share, as `findings` does.
- **Order.** Updates merge in the order the nodes were added, so `findings` has the same order on every run, however fast each check is.
- **One run per step.** If two nodes both lead to the same node, it runs once in the next step.

## End a run

`END` is a target, not a node. Use it in a fixed edge, `.edge("decide", END)`, or return it from a route. It ends that branch. The run completes when no node is left to run, so with parallel branches the run continues until every branch has ended.

A completed run resolves with `status: "completed"`. A run can also pause, with `status: "suspended"` (see [Wait for a person](#wait-for-a-person)), or fail, which rejects `run()` (see [Handle failures](#handle-failures)).

## Nodes that call Agents, and plain TypeScript nodes

A node is a function, so it can do anything your code can. Choose by what the step needs.

**Plain TypeScript nodes** do the work that has one right answer: load a record, validate data, call an API, save a result. They are fast, free and easy to test. This node saves the summary and changes no state:

```ts
// src/nodes/save.ts
import { mkdir, writeFile } from "node:fs/promises";
import type { Node } from "../state.js";

const REPORTS_DIR = "reports";

export const save: Node = async (state) => {
  await mkdir(REPORTS_DIR, { recursive: true });
  await writeFile(`${REPORTS_DIR}/${state.topic}.md`, state.summary ?? "");
};
```

**Agent nodes** do the work that needs a model: research, writing, judging. Define the Agent once, outside the node, and call it with `generate()` or `stream()` as `research` and `analyze` do. Things to know:

- **Pass `ctx.signal`.** Then a cancelled run, or a failure in another node of the same step, also stops the model call.
- **Read the text from `result.messages`.** Store the text or a decision in state, not the whole result: state is merged, stored and sent to clients.
- **Failures.** Neither `generate()` nor `stream()` throws for a failed model call: `generate()` resolves with `status: "failed"` and `error` set, and `stream()` ends with a `stream.end` event whose `error` is set. Check it, as `analyze` and `research` do, and throw, so the graph turns it into `GraphNodeFailed`; otherwise a failed call looks like an empty answer.
- **Status.** An execution that ends early has `result.status` `"stopped"` (a limit ended it) or `"suspended"` (a tool is waiting for an answer). The graph cannot answer an Agent's tool interruption. Check the status and throw, or route on it. For an approval step, use a [graph interruption](#wait-for-a-person) instead of a tool that waits.
- **No memory between calls.** Each call is a new execution. Put everything the Agent needs into the prompt from state, as `research` does with the notes it already has.

A good split is to let the Agent produce text and a plain node or route make the decision: `analyze` turns the answer into `ready`, and `afterAnalyze` reads `ready`.

## How a run executes

1. **Before anything runs.** `run()` and `stream()` parse the input with `inputSchema`, check the wiring (a start exists, every edge points to a known node, every node has an outgoing edge) and check `maxSteps`. Any error here throws before the first node runs.
2. **Initial state.** Input fields are set directly. Every other field starts at its reducer's initial value.
3. **Start a step.** If the run has already used `maxSteps` steps, it fails with `GraphStepLimit`. Otherwise it emits `step.start` with the nodes of the step.
4. **Run the nodes.** Every node of the step starts at once with the same frozen snapshot. Each one that finishes emits `node.end` with its update, in the order they finish. The first node that throws aborts its siblings through `ctx.signal` and fails the run.
5. **Pause, if asked.** If any node returned `ctx.suspend()`, the run waits for the other nodes of the step, then ends with `status: "suspended"`. The updates of the step are kept in the checkpoint, not merged.
6. **Merge.** The updates merge in the order the nodes were added, and the step emits `step.end` with the new state.
7. **Pick the next step.** Each node's fixed edges and routes run on the merged state. A fan-in whose sources have all finished adds its target. Nodes that several edges point to run once.
8. **End.** When the next step has no nodes, the run completes with `graph.completed`. Otherwise it goes back to 3.

## Handle failures

A failure rejects `run()`, and the `for await` loop of `stream()`, with a `TessarGraphError`. Its `code` says what went wrong. Errors raised while the run executes also carry `details.step`, `details.state` (the state before the failing step merged) and `details.steps` (the steps that finished).

```ts
import { END, Graph, GRAPH_ERROR_CODE, last, TessarGraphError } from "@tessar/graph";

const AFTER_FETCH = ["store", END] as const;

const sync = new Graph({ id: "sync", state: { rows: last<number>() } })
  .node("fetch", async () => {
    throw new Error("database is down");
  })
  .node("store", () => ({}))
  .start("fetch")
  .edge("fetch", (s) => (s.rows ? "store" : END), AFTER_FETCH)
  .edge("store", END);

try {
  await sync.run({});
} catch (error) {
  if (TessarGraphError.isInstance(error) && error.code === GRAPH_ERROR_CODE.NODE_FAILED) {
    console.error(error.message, error.details?.node, error.cause);
    // Node fetch failed fetch Error: database is down
  } else throw error;
}
```

| What happened | Error | Details |
| --- | --- | --- |
| A node throws | `GraphNodeFailed` | `details.node`; the thrown error is `cause`. Other nodes of the step are aborted. |
| A route throws | `GraphNodeFailed` | `details.node` is the route's source node, `details.phase` is `"route"`, the thrown error is `cause`. |
| A route returns a target outside its list | `GraphUnknownNode` | The message names the target. |
| A route returns a Promise | `TypeError`, not a `TessarGraphError` | TypeScript rejects an `async` route; at run time the Promise is not a target. |
| A node returns a non-object, or writes an unknown field | `GraphInvalidUpdate` | `details.node`. |
| Two nodes write one `last()` field in one step | `GraphStateConflict` | `details.field` and `details.nodes`. |
| The run reaches `maxSteps` | `GraphStepLimit` | |
| Bad input or wiring | `GraphInvalidInput`, `GraphInvalid` | Thrown when you call `run()` or `stream()`, before any node runs. |

The graph does not retry. To retry, or to recover from an expected failure, do it inside the node and write the outcome to state, so a route can send the run to a fallback:

```ts
import type { NodeContext } from "@tessar/graph";

const PRICES_URL = "https://example.com/prices";
const MAX_ATTEMPTS = 3;

export async function fetchPrices(_state: unknown, ctx: NodeContext): Promise<{ prices?: number[]; error?: string }> {
  for (let attempt = 1; ; attempt++) {
    try {
      const response = await fetch(PRICES_URL, { signal: ctx.signal });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      return { prices: (await response.json()) as number[] };
    } catch (error) {
      if (ctx.signal.aborted || attempt === MAX_ATTEMPTS) return { error: String(error) };
    }
  }
}
```

A route can then return `"fallback"` when `error` is set. Throw only for failures that should stop the whole run.

## Validate input

`inputSchema` is a zod schema that parses the run input before anything runs:

```ts
import { END, Graph, last } from "@tessar/graph";
import { z } from "zod";

const ticket = new Graph({
  id: "ticket",
  state: { subject: last<string>(), priority: last<number>() },
  inputSchema: z.strictObject({ subject: z.string().min(1), priority: z.number().int().min(1).max(3).default(2) }),
})
  .node("triage", () => ({}))
  .start("triage")
  .edge("triage", END);

const result = await ticket.run({ subject: "Login fails" });
// result.state → { subject: "Login fails", priority: 2 }
```

- Input the schema rejects throws `GraphInvalidInput` when you call `run()` or `stream()`, with the zod error as `cause`.
- The schema's output becomes the input, so defaults and transforms apply. Fields the schema does not list are not part of the input: `z.object()` drops them without an error. Use `z.strictObject()` to reject them.
- Without a schema, the input is still checked: it must be an object of known state fields with JSON values, and an `append()` field must be an array.
- `describe()` returns the schema as JSON Schema, which the server and CLI use. A schema JSON Schema cannot express, such as `z.date()`, throws `InvalidConfiguration` when you create the graph.

## Stream progress

`stream()` runs the graph and yields an event as each step starts and ends, as each node finishes, and for each `ctx.progress()`:

```ts
// src/stream.ts
import { report } from "./graph.js";

for await (const event of report.stream({ topic: "solid-state batteries" })) {
  if (event.type === "step.start") console.log(`\nstep ${event.step}:`, event.nodes.join(", "));
  if (event.type === "node.progress") process.stdout.write(String(event.progress));
  if (event.type === "graph.completed") console.log("\n", event.result.state.summary);
}
```

Each step yields these events, in this order:

```ts
// { type: "step.start", step: 0, nodes: ["research"] }
// { type: "node.progress", step: 0, node: "research", progress: "Solid-state" }   one per ctx.progress()
// { type: "node.end", step: 0, node: "research", update: { notes: "…", rounds: 1 } }
// { type: "step.end", step: 0, state: { topic: "…", notes: ["…"], rounds: 1, … } }
```

- The last event is `graph.completed` or `graph.suspended`, each with the same `result` that `run()` returns.
- `node.end` events come in the order nodes finish. `step.end` holds the state merged in node order.
- A step that pauses has `step.start` and a `node.end` for each node that returned an update, then `graph.suspended`. It has no `step.end`.
- Bad input or wiring throws when you call `stream()`. A failure during the run rejects the `for await` loop.
- Breaking out of the loop aborts the running nodes. Pass `{ signal }` to cancel the run from elsewhere; the loop then throws the signal's reason.

## Wait for a person

A node pauses the run by returning `ctx.suspend(definition, payload)`. The definition says what the answer looks like and how it becomes a state update. Add an approval step to `report`:

```ts
// src/approval.ts
import { defineNodeInterruption } from "@tessar/graph";
import { z } from "zod";

export const approval = defineNodeInterruption({
  id: "report:approve",
  version: 1,
  responseSchema: z.object({ approved: z.boolean() }),
  resolve: (answer) => ({ approved: answer.approved }),
});
```

The node sends the summary as the payload, which the person sees. It must be JSON:

```ts
// src/nodes/approve.ts
import { approval } from "../approval.js";
import type { Node } from "../state.js";

export const approve: Node = (state, ctx) => ctx.suspend(approval, { summary: state.summary ?? "" });
```

Send a ready summary to `approve` instead of ending:

```ts
// src/routes.ts
import { END } from "@tessar/graph";
import type { State } from "./state.js";

const MAX_RESEARCH_ROUNDS = 3;

export const AFTER_ANALYZE = ["approve", "research", END] as const;

export function afterAnalyze(state: Readonly<State>): (typeof AFTER_ANALYZE)[number] {
  if (state.ready) return "approve";
  return state.rounds < MAX_RESEARCH_ROUNDS ? "research" : END;
}
```

Add the node, register the interruption and end after it:

```ts
// src/graph.ts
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

Now `run()` resolves with `status: "suspended"` once the summary is ready. Answer each interrupt by its ID with `resume()`:

```ts
// src/approve-run.ts
import { report } from "./graph.js";

const paused = await report.run({ topic: "solid-state batteries" });
if (paused.status === "suspended") {
  const [interrupt] = paused.interrupts;
  // interrupt → { id: "2:approve", node: "approve",
  //               definitionId: "report:approve", definitionVersion: 1, payload: { summary: "…" } }
  const done = await report.resume(paused.checkpoint, { [interrupt!.id]: { approved: true } });
  console.log(done.status, done.state.approved); // "completed" true
}
```

- **The node does not run again.** `responseSchema` parses the answer, and `resolve(answer, payload)` turns it into the node's update. The graph merges it and continues. Put work that must happen after the answer in the next node, so it runs once.
- **Interrupt IDs** are `<step>:<node>`. `resume()` needs one answer per pending interrupt, keyed by ID. A missing answer, an unknown ID or an answer that fails the schema throws `GraphInvalidResume` before anything runs, and you can try again with the same checkpoint.
- **Parallel steps.** If other nodes ran in the paused step, their updates wait in the checkpoint and merge together with the answers. They do not run again either.
- **Register it.** A node that suspends with an interruption the graph did not register with `.interruption()` fails the run with `GraphInvalid`.
- **Versions.** A checkpoint names the interruption's `id` and `version`. When the answer changes shape, add a new version and keep the old one registered until its paused runs are answered.
- **Keep checkpoints on the server.** A checkpoint is plain JSON that holds the whole state. Anyone who can edit it can change the state, so never accept one from a client. A [graph store](#store-runs) keeps it for you.

`resumeStream()` is `resume()` as events. The paused step has no new `step.start`: each answered node yields `node.end` with the update from its answer, then the step yields `step.end`, and later steps follow as usual.

## Store runs

`runGraph()` and `resumeGraph()` run a graph and save it in a `GraphStore` after every step. The checkpoint stays in the store, so the caller only needs the run ID:

```ts
// src/stored.ts
import { MemoryGraphStore, resumeGraph, runGraph } from "@tessar/graph";
import { report } from "./graph.js";

const store = new MemoryGraphStore();
const scope = { userId: "u1" };

let runId = "";
for await (const event of runGraph(store, report, { topic: "solid-state batteries" }, { scope })) {
  if (event.type === "graph.started") runId = event.runId;
  if (event.type === "graph.failed") console.error(event.error.message);
}

const run = await store.get("report", runId, { scope });
if (run?.status === "suspended") {
  const answers = { [run.interrupts[0]!.id]: { approved: true } };
  for await (const event of resumeGraph(store, report, runId, answers, { scope })) {
    if (event.type === "graph.completed") console.log(event.result.state.approved); // true
  }
}
```

Both start with a `graph.started` event that carries the `runId` and `startedAt`, then yield the events of `stream()`. A stored run has a status:

| Status | Meaning |
| --- | --- |
| `running` | Created, claimed by a resume, or between steps |
| `suspended` | Waiting for answers; `interrupts` lists them |
| `completed` | Finished; `state` is the final state |
| `failed` | A node, route or the store failed; `error` says why |
| `cancelled` | The `signal` aborted, or the caller stopped reading the events |

- **Failures are stored, not thrown.** A failed run is saved with its error, and the events end with `graph.failed`. Bad input, wiring or answers still throw, before a run is created or claimed, so nothing is stored for them.
- **One resume wins.** `resumeGraph()` claims the run before it continues. A second resume of the same run, or a resume of a run that is not `suspended`, throws `GraphRunConflict`. A run that does not exist in `scope` throws `GraphRunNotFound`.
- **Scope.** `scope` is saved with the run. `get()`, `list()`, `steps()`, `delete()` and `resumeGraph()` only find a run whose scope has every key of the query scope with the same value.
- **Reading runs.** `store.list({ graphId: "report", status: "suspended", scope })` pages through runs, newest first. `store.steps("report", runId, { scope })` returns each stored step with its nodes, updates and state.
- **Rejected resumes change nothing.** Answers that fail the schema throw `GraphInvalidResume`, and a pending step outside `maxSteps` throws `GraphStepLimit`. Both are checked before the claim, so the run stays `suspended` and can be answered again.
- **JSON only.** State and updates must be JSON to be stored; anything else fails the run with `GraphInvalidUpdate`.
- **Outcomes the store refuses.** If the store cannot save the final state or checkpoint, for example because it is larger than the database accepts, the run is stored as `failed` with the store's error. If the store cannot save even that, the error is thrown and the run stays `running`.

### Database stores

`MemoryGraphStore` loses its runs when the process exits. To keep them, use the graph store of a database package. Each one creates its `tessar_graph_runs` and `tessar_graph_steps` tables or collections the first time it opens. You own the connection: `store.close()` leaves it open. Install `@tessar/graph` beside the database package.

With libSQL:

```ts
// src/store.ts
import Database from "libsql";
import { createLibsqlGraphStore } from "@tessar/libsql/graph";

const database = new Database("./graph.db");
export const store = await createLibsqlGraphStore({ database });
```

With PostgreSQL, pass a `pg` pool. Tables go in the `tessar` schema unless you pass `schema`:

```ts
import pg from "pg";
import { createPostgresqlGraphStore } from "@tessar/postgresql/graph";

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
export const store = await createPostgresqlGraphStore({ pool });
```

With MongoDB, pass a `Db`. MongoDB needs a replica set or a sharded deployment, because the store uses transactions:

```ts
import { MongoClient } from "mongodb";
import { createMongoDBGraphStore } from "@tessar/mongodb/graph";

const client = await new MongoClient(process.env.MONGODB_URL!).connect();
export const store = await createMongoDBGraphStore({ database: client.db("app") });
```

To keep runs somewhere else, implement the `GraphStore` interface and check it with `graphStoreConformance()` from `@tessar/graph/testing`; see [GraphStore](../reference/graph.md#graphstore).

## Serve graphs over HTTP

Register each graph with its store on the `Tessar` runtime of [`@tessar/server`](server/index.md):

```ts
// src/index.ts
import { Tessar } from "@tessar/server";
import { report } from "./graph.js";
import { store } from "./store.js";

export default new Tessar({ graphs: [{ graph: report, store }] });
```

This adds `/api/graphs` routes to describe a graph, run or stream it, list its runs, read a run and its steps, resume and delete, in the caller's scope. The [HTTP API reference](../reference/http-api.md#graphs) lists every route. From [`@tessar/client`](client.md):

```ts
// src/client.ts
import { TessarClient } from "@tessar/client";

const client = new TessarClient({ baseURL: "http://127.0.0.1:4117" });
const graph = client.getGraph("report");

const run = await graph.run({ topic: "solid-state batteries" });
if (run.status === "suspended") {
  const done = await graph.runs.get(run.runId).resume({ [run.interrupts[0]!.id]: { approved: true } });
  console.log(done.status, done.state);
}

for await (const event of await graph.stream({ topic: "sodium-ion batteries" })) {
  if (event.type === "node.progress") console.log(event.progress);
}
```

- **Checkpoints stay on the server.** Clients see a run's `interrupts` and answer them by ID, never the checkpoint.
- **A failed run is a result.** `run` answers 200 with `status: "failed"`, and a stream ends with `graph.failed`. Input the schema rejects, and bad answers, answer 400; an unknown run 404; a run that is not suspended, or one already being resumed, 409.
- **Disconnecting does not cancel a run.** It finishes and is stored; read it later with `graph.runs.get(runId).info()`.
- **Shutdown.** `tessar.shutdown()` cancels runs still in progress and waits until they are stored as `cancelled`. It never closes your stores.

## Run graphs from the CLI

The CLI loads the default `Tessar` export of `src/index.ts` and runs its graphs in its own process, so Agent nodes spend real tokens:

```sh
npx @tessar/cli graph list
npx @tessar/cli graph run report --input '{"topic":"solid-state batteries"}'
npx @tessar/cli graph resume report <runId> --answer '{"approved":true}'
npx @tessar/cli graph runs report --status suspended
npx @tessar/cli graph draw report -o report.mmd
```

- `run` and `resume` print each step, each `ctx.progress()` value and each node as it finishes. A suspended run prints its `runId`, each interrupt's ID and payload, and the `resume` command to answer it.
- `--answer` answers the only pending interrupt, or the one you name with `--interrupt <id>`. With several pending interrupts, pass one JSON object keyed by interrupt ID.
- `resume` and `runs` start a new process, so they need a database store. Runs in `MemoryGraphStore` end with the process.
- A failed run or any error exits with code 1.

Paste the Mermaid text from `draw`, or from `report.toMermaid()`, into [mermaid.live](https://mermaid.live) to see the graph. Solid arrows are fixed edges and dashed arrows are route targets.

## Test a graph

Because routes and nodes are plain functions in their own files, you can test each part on its own. A route is a pure function of the state:

```ts
// test/routes.test.ts
import { END } from "@tessar/graph";
import { expect, test } from "vitest";
import { afterAnalyze } from "../src/routes.js";

const base = { topic: "x", notes: [], summary: undefined, approved: undefined };

test("goes back to research until the notes are ready", () => {
  expect(afterAnalyze({ ...base, rounds: 1, ready: false })).toBe("research");
  expect(afterAnalyze({ ...base, rounds: 3, ready: false })).toBe(END);
});
```

To run the whole graph without a model, replace the shared model with a `ScriptedProvider` from `@tessar/core/testing`. Its responses play in order, one per model call:

```ts
// test/report.test.ts
import { expect, test, vi } from "vitest";
import { report } from "../src/graph.js";

vi.mock("../src/model.js", async () => {
  const { ScriptedProvider } = await import("@tessar/core/testing");
  return {
    model: new ScriptedProvider([
      { text: "Fact one." },
      { text: "NEED MORE" },
      { text: "Fact two." },
      { text: "Both facts, in one paragraph." },
    ]),
  };
});

test("researches twice, then asks for approval", async () => {
  const paused = await report.run({ topic: "solid-state batteries" });
  expect(paused.steps.map((step) => step.nodes)).toEqual([["research"], ["analyze"], ["research"], ["analyze"]]);
  expect(paused.status).toBe("suspended");
  if (paused.status !== "suspended") return;
  const done = await report.resume(paused.checkpoint, { [paused.interrupts[0]!.id]: { approved: true } });
  expect(done.state.approved).toBe(true);
});
```

See [Testing](../reference/testing.md) for `ScriptedProvider`, including scripted tool calls and errors.

## Choosing the right pattern

### Quick reference

| You want | Write |
| --- | --- |
| Run `b` after `a` | `.edge("a", "b")` |
| Choose the next node from the state | `.edge("a", route, TARGETS)` |
| Run `b` and `c` at the same time | `.edge("a", ["b", "c"])`, `.start(["b", "c"])` or a route that returns `["b", "c"]` |
| Run `d` once `b` and `c` have both finished | `.edge(["b", "c"], "d")` |
| Repeat a node | A route that returns it again, with a counter in state |
| End a branch | `END` as an edge target or a route's return value |
| Wait for a person | `ctx.suspend()` in a node, `.interruption()` on the graph |

### When does the next node run?

| Edge | The target runs |
| --- | --- |
| Fixed edge `.edge(a, b)` | In the step after `a`'s step |
| Route `.edge(a, route, targets)` | In the step after `a`'s step, after the whole step has merged |
| Fan-out `.edge(a, [b, c])` | Both in the step after `a`'s step, on the same snapshot |
| Fan-in `.edge([b, c], d)` | In the step after the later of `b` and `c` finishes |

### Graph or Agent loop?

| | Agent loop | Graph |
| --- | --- | --- |
| Who decides the next action | The model | Your code: edges and routes |
| Good for | Open-ended tasks, conversations, picking among tools | Known processes with fixed steps, checks and approvals |
| Pauses for a person | A tool that suspends, answered through the Agent | `ctx.suspend()` in a node, answered by interrupt ID |
| Progress you can store and list | Threads, with a Controller and storage | Runs and steps, with a `GraphStore` |

Combine them: let a node call an Agent for the part that needs judgment, and keep the order of the work in the graph.

### Route or logic inside a node?

| Put it in a route when | Put it in a node when |
| --- | --- |
| It chooses which node runs next | It computes a value other steps read |
| It reads state and nothing else | It needs I/O, an Agent call or `await` |
| You want it drawn as a branch in `toMermaid()` and visible in `steps` | The choice only changes how the node does its own work |

A node can make a decision and store it, as `analyze` stores `ready`, and a route can then act on it. That keeps the route synchronous and the decision visible in the step's update.

### When to split a node

Split a node into two when:

- the parts can run in parallel, such as independent checks;
- a part may need a person's answer, because the paused node's own work is not repeated after resume, only its answer is merged;
- you want to retry, loop back to or skip one part;
- one part calls a model and the other is plain code you want to test without one.

Keep work in one node when the parts always run together and share local values that do not belong in state. Every node adds a step, a stored step record and an event, and everything one node passes to the next has to go through state.

## Next steps

| Goal | Start here |
| --- | --- |
| Give a node's Agent tools | [Tools](tools.md) |
| Show an Agent's text as it streams | [Streaming](streaming.md) |
| Serve graphs beside your Agents | [Server](server/index.md) |
| Call graphs from a browser or another service | [Client](client.md) |
| Route on a typed classification | [TypeSafe](typesafe.md) |
| Keep runs in PostgreSQL or MongoDB | [Storage](../integrations/storage.md) |
| Every CLI command and flag | [Graph reference: CLI](../reference/graph.md#cli) |
| Write your own `GraphStore` | [GraphStore](../reference/graph.md#graphstore) and its conformance suite |

The [`@tessar/graph` reference](../reference/graph.md) lists every export, event, run status and error code.
