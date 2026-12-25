---
title: Graphs
description: Run a multi-step workflow as a graph of Agent calls and plain TypeScript steps, with state from zod schemas, branches, loops, parallel steps, run context, pauses for a person and stored runs.
---

# Graphs

A graph runs a workflow as a set of steps, called nodes, that share one typed state. A node can call an Agent, run plain TypeScript or wait for a person's answer. Edges and routes between the nodes decide what runs next, so the order of the work is fixed in your code instead of being left to a model.

`@beavory/graph` needs no Controller or Session. A node calls an Agent the same way any other code does. You can run a graph in a script, store its runs in a database, serve it over HTTP and run it from the CLI.

## Quickstart

This graph, `report`, researches a topic with one Agent and summarizes the notes with a second one. If the notes are too thin, it goes back to research. Install the package in a project created with `npx @beavory/cli new` (see [Installation](installation.md)):

```sh
npm install @beavory/graph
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

The state lists every field the nodes share. Each field has a reducer, which takes the field's zod schema and says how a node's update merges into it. Derive the types the nodes use from the same object:

```ts
// src/state.ts
import { append, last, reduce, type StateOf, type UpdateOf } from "@beavory/graph";
import { z } from "zod";

export const state = {
  topic: last(z.string().min(1)),
  notes: append(z.string()),
  rounds: reduce(z.number().int(), (total, added) => total + added, 0),
  summary: last(z.string().optional()),
  ready: last(z.boolean().optional()),
  approved: last(z.boolean().optional()),
};

export type State = StateOf<typeof state>;
export type Update = UpdateOf<typeof state>;
```

The two Agents share one model:

```ts
// src/model.ts
import { OpenAIChat } from "@beavory/openai";

export const model = new OpenAIChat({
  apiKey: process.env.OPENAI_API_KEY!,
  model: process.env.OPENAI_MODEL!,
});
```

The `research` node streams its Agent and forwards each piece of text with `ctx.progress()`, so a caller can show progress while it runs:

```ts
// src/nodes/research.ts
import { Agent, stream, text } from "@beavory/core";
import type { NodeContext } from "@beavory/graph";
import { model } from "../model.js";
import type { State, Update } from "../state.js";

const researcher = new Agent({
  id: "researcher",
  model,
  instructions: "List short, checkable facts about the topic. One fact per line.",
});

export async function research(state: Readonly<State>, ctx: NodeContext): Promise<Update> {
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
}
```

The `analyze` node waits for the whole answer with `generate()` and turns it into two fields, the summary and a yes-or-no decision:

```ts
// src/nodes/analyze.ts
import { Agent } from "@beavory/core";
import type { NodeContext } from "@beavory/graph";
import { model } from "../model.js";
import type { State, Update } from "../state.js";

const NEED_MORE = "NEED MORE";

const analyst = new Agent({
  id: "analyst",
  model,
  instructions: `Summarize the notes in one paragraph. If they are not enough, answer only "${NEED_MORE}".`,
});

export async function analyze(state: Readonly<State>, ctx: NodeContext): Promise<Update> {
  const result = await analyst.generate(state.notes.join("\n"), { signal: ctx.signal });
  if (result.status !== "completed") throw new Error(`analyst ${result.status}: ${result.error?.message ?? ""}`);
  const summary = result.messages
    .flatMap((message) => message.content)
    .flatMap((part) => (part.type === "text" ? [part.text] : []))
    .join("");
  return { summary, ready: !summary.includes(NEED_MORE) };
}
```

A route reads that decision and picks the next node. Keep it next to the list of targets it may return:

```ts
// src/routes.ts
import { END } from "@beavory/graph";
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
import { Graph } from "@beavory/graph";
import { analyze } from "./nodes/analyze.js";
import { research } from "./nodes/research.js";
import { AFTER_ANALYZE, afterAnalyze } from "./routes.js";
import { state } from "./state.js";

export const report = new Graph({ id: "report", state })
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

const outcome = await report.run({ topic: "solid-state batteries" });
if (outcome.status !== "completed") throw new Error(outcome.error?.message ?? outcome.status);
console.log(outcome.state.rounds, outcome.state.summary);
```

Build and run it:

```sh
npm run build && node --env-file=.env dist/run.js
```

Here is what happens:

1. `run()` parses the input with the schema the fields compose: `topic` must be a non-empty string, and every other field may be left out. A left-out field starts at its reducer's initial value: `notes` is `[]`, `rounds` is `0`, the optional `last()` fields are `undefined`.
2. Step 0 runs `research`. Its update `{ notes: "…", rounds: 1 }` is parsed by the field schemas and merges into the state: `notes` gets one item and `rounds` becomes `1`.
3. The fixed edge sends the run to `analyze` in step 1. It writes `summary` and `ready`.
4. `afterAnalyze` runs on the merged state. If `ready` is true it returns `END`, no node is left to run, and the run completes. If not, step 2 runs `research` again with the notes it already has, and so on, for up to three rounds.

A run where the analyst asked for more once prints:

```text
2 Solid-state batteries replace the liquid electrolyte with a solid one, which ...
```

`run()` resolves with the run's outcome: `graphId`, `runId`, `status`, the whole `state` at the end, `interrupts`, `checkpoint`, `error`, `startedAt` and `endedAt`. See [The outcome](#the-outcome).

To start from one file instead, `npx @beavory/cli g graph review` writes a small graph to `src/graphs/review.ts` and prints how to register it.

## When to use a graph

Use a graph when you know the steps and their order, and want each one to be a function you can read, test and resume. Use an Agent on its own when the model should decide what to do next.

| You need | Use |
| --- | --- |
| A model that picks tools in a loop until it is done | An [Agent](agents.md) on its own |
| A conversation that continues across messages | A [Session](sessions-and-threads.md) |
| Fixed steps, branches you decide, checks that run in parallel, a person's approval, runs you can list and resume later | A graph |

The two work together: each node that needs a model calls an Agent, and the graph decides what happens around those calls. See [Choosing the right pattern](#choosing-the-right-pattern) for more detailed comparisons.

## Core principles

### State from schemas

A graph's state is one object. You declare each field with a reducer that takes the field's zod schema:

| Reducer | Run input | Starts as | A node's update | Use it for |
| --- | --- | --- | --- | --- |
| `last(schema)` | The schema's input; required unless the schema accepts `undefined`, as `.optional()` and `.default()` do | The input value, or `undefined` | Replaces the value | A value one node owns: a summary, a decision, an ID |
| `append(item)` | An optional array of items | The input array, or `[]` | Adds one item, or every item of an array | Lists that grow: notes, findings, a log |
| `reduce(schema, fn, initial)` | Optional, the schema's input | The input value, or `initial` parsed by the schema | `fn(current, update)` | Totals, counters, merged objects |

- **Types come from the schemas.** Nodes read each field as its schema's output, and callers pass its input; you never write a type argument. `StateOf<typeof state>` is the state a node reads. `UpdateOf<typeof state>` is what it returns: every field is optional, and an `append()` field takes one item or an array.
- **Every write is checked.** The run input is parsed by the composed schema, and each update is parsed field by field when its step merges. A field set to `undefined` is not a write, so `{ summary: undefined }` leaves `summary` as it was.
- **`reduce()` checks its start.** `initial` must match the schema, or `reduce()` throws `InvalidConfiguration`. `fn` gets parsed values and must return JSON.
- **State is JSON.** Schema outputs must be JSON (strings, numbers, booleans, `null`, arrays and plain objects), because runs are [stored](#store-runs) and [checkpointed](#wait-for-a-person). Keep Dates, class instances and functions out of it.
- **`resume` and `recover` are reserved.** `run({ resume })` continues a paused run and `run({ recover })` a crashed or failed one, so no field can have those names: `new Graph()` throws `GraphInvalid`.

### Nodes return updates

A node is a function `(state, ctx) => update`, sync or async. It reads a frozen snapshot of the state and returns only the fields it changes. It never mutates the state; the graph merges the update after the step.

- Returning nothing, or `{}`, changes nothing.
- An update that is not an object, writes a field that is not in the state, or fails a field's schema fails the run with core's `InvalidData` (`details.target` `"update"`, `details.node`).
- `ctx.signal` aborts when the run is cancelled or another node of the same step fails. Pass it to every Agent call and `fetch`.
- `ctx.progress(value)` sends a live value to [`stream()`](#stream-progress) as a `node.progress` event. `ctx.step` is the step index, from 0. `ctx.context` is the [run context](#pass-run-context).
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
import { append, END, Graph, last, reduce } from "@beavory/graph";
import { z } from "zod";

const words = new Graph({
  id: "words",
  state: {
    text: last(z.string()),
    words: append(z.string()),
    count: reduce(z.number().int(), (total, added) => total + added, 0),
  },
})
  .node("trim", (s) => ({ text: s.text.trim() }))
  .node("split", (s) => {
    const parts = s.text.split(" ");
    return { words: parts, count: parts.length };
  })
  .start("trim")
  .edge("trim", "split")
  .edge("split", END);

const outcome = await words.run({ text: "  hello graph world " });
```

`.start("trim")` sets the first step. Each edge adds the next one: `trim` runs in step 0, `split` in step 1, and `END` ends the run.

### Output structure

```ts
// outcome →
// {
//   graphId: "words",
//   runId: "…",
//   status: "completed",
//   state: { text: "hello graph world", words: ["hello", "graph", "world"], count: 3 },
//   interrupts: [],
//   checkpoint: null,
//   error: null,
//   startedAt: "…",
//   endedAt: "…"
// }
```

The outcome holds the state at the end. To see each step's nodes, updates and merged state, read [`stream()`](#stream-progress), or [store the run](#store-runs) and read its steps.

### Key points

- `split` reads the trimmed text because the update of step 0 merged before step 1 started.
- `text` needs no `!`: `last(z.string())` is required in the run input, so nodes read it as a `string`.
- Add a node with `.node()` before any edge that names it. Node names are checked by TypeScript, so a typo in an edge does not compile.
- Every node needs an outgoing edge, even if it is only `END`. A node without one rejects the call with `GraphInvalid` before anything runs.

## Conditional routes

Use a route when the next node depends on the state: an amount over a limit, a classifier's answer, a check that failed.

```ts
import { append, END, Graph, last } from "@beavory/graph";
import { z } from "zod";

const REVIEW_THRESHOLD = 100;
const AFTER_PRICE = ["review", "ship"] as const;

function afterPrice(s: Readonly<{ amount: number }>): (typeof AFTER_PRICE)[number] {
  return s.amount > REVIEW_THRESHOLD ? "review" : "ship";
}

const order = new Graph({ id: "order", state: { amount: last(z.number()), log: append(z.string()) } })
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
// small.state → { amount: 40, log: ["priced", "shipped"] }
```

### Key points

- A route runs after its node's step, on the state with that step's updates merged.
- It returns one target, `END`, or an array of targets to run together in the next step. An empty array ends that branch.
- The target list is checked while the run executes. A route that returns a target outside it fails the run with `GraphUnknownNode`. `toMermaid()` and `npx @beavory/cli graph draw` draw each listed target as a dashed arrow.
- A node can have a fixed edge and a route at the same time; the next step runs the targets of both.

## Loops

A route that returns an earlier node makes a loop. Keep a counter in state and stop at a limit, as the Quickstart does with `rounds`:

```ts
import { END, Graph, last, reduce } from "@beavory/graph";
import { z } from "zod";

const GOOD_ENOUGH = 3;
const MAX_ATTEMPTS = 5;
const AFTER_IMPROVE = ["improve", END] as const;

function afterImprove(s: Readonly<{ quality: number | undefined; attempts: number }>): (typeof AFTER_IMPROVE)[number] {
  if ((s.quality ?? 0) >= GOOD_ENOUGH) return END;
  return s.attempts < MAX_ATTEMPTS ? "improve" : END;
}

const draft = new Graph({
  id: "draft",
  state: {
    quality: last(z.number().optional()),
    attempts: reduce(z.number().int(), (total, added) => total + added, 0),
  },
})
  .node("improve", (s) => ({ quality: (s.quality ?? 0) + 1, attempts: 1 }))
  .start("improve")
  .edge("improve", afterImprove, AFTER_IMPROVE);

const outcome = await draft.run({});
```

### Output structure

```ts
// outcome.state → { quality: 3, attempts: 3 }
// three steps ran, each with ["improve"]
```

### Key points

- Each pass through the loop is a new step, with its own `step.start` and `step.end` events and its own stored step.
- A loop that never ends stops when the run reaches `maxSteps` steps, 25 by default: the outcome is `stopped` with `reason` `"GraphStepLimit"`, as an Agent stops at a limit. Pass `{ maxSteps }` in the options of `run()` or `stream()` to change it. The limit counts every step of the run, including the ones before a resume.
- Use your own counter for the normal exit, as `afterImprove` does with `MAX_ATTEMPTS`, and keep `maxSteps` as the safety net. A run that hits the step limit stops; a route that returns `END` completes.

## Parallel nodes

An edge to an array of nodes runs them in the same step. An edge from an array, called a fan-in, waits for all of them:

```ts
import { append, END, Graph, last } from "@beavory/graph";
import { z } from "zod";

const PII = /\b\d{3}-\d{2}-\d{4}\b/;
const MAX_LENGTH = 2000;

const checks = new Graph({
  id: "checks",
  state: { text: last(z.string()), findings: append(z.string()), verdict: last(z.enum(["accept", "reject"]).optional()) },
})
  .node("checkPii", (s) => (PII.test(s.text) ? { findings: "pii" } : {}))
  .node("checkLength", (s) => (s.text.length > MAX_LENGTH ? { findings: "long" } : {}))
  .node("decide", (s) => ({ verdict: s.findings.length ? "reject" : "accept" }))
  .start(["checkPii", "checkLength"])
  .edge(["checkPii", "checkLength"], "decide")
  .edge("decide", END);

const outcome = await checks.run({ text: "Call me at 123-45-6789" });
```

### Output structure

```ts
// outcome.state → { text: "Call me at 123-45-6789", findings: ["pii"], verdict: "reject" }
// step 0 ran ["checkPii", "checkLength"], step 1 ran ["decide"]
```

### Key points

- **Fan-out.** `.start([a, b])`, `.edge(x, [a, b])` or a route that returns `[a, b]` runs `a` and `b` in the same step. They read the same snapshot, so neither sees the other's update.
- **Fan-in.** `.edge([a, b], c)` runs `c` once both have finished, however many steps each branch takes. A fan-in needs at least two sources. A run that ends while a fan-in still waits for a source fails with `GraphJoinIncomplete`.
- **Shared fields.** Two nodes that write the same `last()` field in one step fail the run with `GraphStateConflict`. Use `append()` or `reduce()` for fields that parallel nodes share, as `findings` does.
- **Order.** Updates merge in the order the nodes were added, so `findings` has the same order on every run, however fast each check is.
- **One run per step.** If two nodes both lead to the same node, it runs once in the next step.

## End a run

`END` is a target, not a node. Use it in a fixed edge, `.edge("decide", END)`, or return it from a route. It ends that branch. The run completes when no node is left to run, so with parallel branches the run continues until every branch has ended.

### The outcome

`run()` resolves with one outcome, and the last event of `stream()` carries the same one. Its `status` says how the run ended, and `reason` why, with the same values an [Agent outcome](executions.md) uses; an Agent's `interrupted` has no graph equivalent:

| `status` | When | What you have |
| --- | --- | --- |
| `"completed"` | No node was left to run | `state` is the final state; `reason` and `error` are `null` |
| `"suspended"` | A node is [waiting for a person](#wait-for-a-person) | `interrupts` lists what it waits for, `checkpoint` continues it, `endedAt` is `null` |
| `"stopped"` | The run reached `maxSteps` | `reason` is `"GraphStepLimit"`, `error` is `null`; `state` is the state after the last step |
| `"failed"` | A node, route, reducer or update failed | `error` says why and `reason` is its code; `state` is the state before the step that failed. See [Handle failures](#handle-failures) |
| `"cancelled"` | The `signal` aborted after the run started | `reason` is a string abort reason, else `"Cancelled"`, as an Agent records it; `error` is `null`; `state` is the state before the step that was running |

`run()` resolves in all of these cases, so check `status` before you use the state. It rejects only when nothing ran or the run could not be stored; see [Handle failures](#handle-failures).

## Nodes that call Agents, and plain TypeScript nodes

A node is a function, so it can do anything your code can. Choose by what the step needs.

**Plain TypeScript nodes** do the work that has one right answer: load a record, validate data, call an API, save a result. They are fast, free and easy to test. This node saves the summary and changes no state:

```ts
// src/nodes/save.ts
import { mkdir, writeFile } from "node:fs/promises";
import type { State } from "../state.js";

const REPORTS_DIR = "reports";

export async function save(state: Readonly<State>): Promise<void> {
  await mkdir(REPORTS_DIR, { recursive: true });
  await writeFile(`${REPORTS_DIR}/${state.topic}.md`, state.summary ?? "");
}
```

**Agent nodes** do the work that needs a model: research, writing, judging. Define the Agent once, outside the node, and call it with `generate()` or `stream()` as `research` and `analyze` do. Things to know:

- **Pass `ctx.signal`.** Then a cancelled run, or a failure in another node of the same step, also stops the model call.
- **Read the text from `result.messages`.** Store the text or a decision in state, not the whole result: state is merged, stored and sent to clients.
- **Failures.** Neither `generate()` nor `stream()` throws for a failed model call: `generate()` resolves with `status: "failed"` and `error` set, and `stream()` ends with a `stream.end` event whose `error` is set. Check it, as `analyze` and `research` do, and throw, so the graph turns it into `GraphNodeFailed`; otherwise a failed call looks like an empty answer.
- **Status.** An execution that ends early has `result.status` `"stopped"` (a limit ended it) or `"suspended"` (a tool is waiting for an answer). The graph cannot answer an Agent's tool interruption. Check the status and throw, or route on it. For an approval step, use a [graph interruption](#wait-for-a-person) instead of a tool that waits.
- **No memory between calls.** Each call is a new execution. Put everything the Agent needs into the prompt from state, as `research` does with the notes it already has.

A good split is to let the Agent produce text and a plain node or route make the decision: `analyze` turns the answer into `ready`, and `afterAnalyze` reads `ready`.

## How a run executes

1. **Before anything runs.** `run()` and `stream()` check the wiring (a start exists, every edge points to a known node, every node has an outgoing edge), the options and the `signal`, then parse the input and the [context](#pass-run-context). A resume checks its checkpoint and answers instead of the input. Any error here rejects `run()`, and `stream()` throws when you call it, except for a resume by `runId`: it reads the stored run when iteration starts, so `stream()` throws the store's and the answers' errors on the first iteration.
2. **Initial state.** Each input field is the schema's output. Every other field starts at its reducer's initial value.
3. **Start.** The run emits `graph.started` with its `runId` and `startedAt`.
4. **Start a step.** If the run has already used `maxSteps` steps, it ends `stopped` with reason `GraphStepLimit`. Otherwise it emits `step.start` with the nodes of the step.
5. **Run the nodes.** Every node of the step starts at once with the same frozen snapshot. Each one that finishes emits `node.end` with its update, in the order they finish. The first node that throws aborts its siblings through `ctx.signal` and fails the run.
6. **Pause, if asked.** If any node returned `ctx.suspend()`, the run waits for the other nodes of the step, then ends with `graph.suspended`. The updates of the step are kept in the checkpoint, not merged, but they are checked as a merge would check them: an invalid update or two writes to one `last()` field fail the run instead of pausing it.
7. **Merge.** Each update is parsed by the field schemas, then merges in the order the nodes were added, and the step emits `step.end` with the new state.
8. **Pick the next step.** Each node's fixed edges and routes run on the merged state. A fan-in whose sources have all finished adds its target. Nodes that several edges point to run once.
9. **End.** When the next step has no nodes, the run ends with `graph.end` and a `completed` outcome. Otherwise it goes back to 4. A failure or an abort at any point after 3 also ends with `graph.end`, with a `failed` or `cancelled` outcome.

## Handle failures

A failure while the run executes does not reject `run()`: it resolves with `status: "failed"`, and the outcome's `error` says why. The error keeps the `step` it happened in, the `node` when a node caused it, and the thrown error as `details.cause`:

```ts
import { END, Graph, last } from "@beavory/graph";
import { z } from "zod";

const AFTER_FETCH = ["store", END] as const;

const sync = new Graph({ id: "sync", state: { rows: last(z.number().optional()) } })
  .node("fetch", async () => {
    throw new Error("database is down");
  })
  .node("store", () => ({}))
  .start("fetch")
  .edge("fetch", (s) => (s.rows ? "store" : END), AFTER_FETCH)
  .edge("store", END);

const outcome = await sync.run({});
if (outcome.status === "failed") {
  console.error(outcome.error?.code, outcome.error?.message, outcome.error?.details?.node);
  // GraphNodeFailed Node fetch failed fetch
}
```

| What happened | `error.code` | Details |
| --- | --- | --- |
| A node throws | `GraphNodeFailed` | `node`; the thrown error is `cause`. Other nodes of the step are aborted. |
| A route throws | `GraphNodeFailed` | `node` is the route's source node, `phase` is `"route"`, the thrown error is `cause`. |
| A `reduce()` function throws | `GraphNodeFailed` | `phase` is `"merge"`, the thrown error is `cause`. |
| An interruption's `resolve` throws | `GraphNodeFailed` | `node`; the thrown error is `cause`. |
| A route returns a target outside its list | `GraphUnknownNode` | `node`; the message names the target. |
| A route returns a Promise | A plain `TypeError` | TypeScript rejects an `async` route; at run time the Promise is not a target. |
| An update is not an object, writes an unknown field, fails a field's schema, or a `reduce()` result is not JSON | `InvalidData` | `target` `"update"`, `node`, `issues`. |
| `ctx.progress()` or `ctx.suspend()` got a value its schema rejects, and the node did not catch it | `InvalidData` | `target` `"progress"` or `"payload"`, `node`, `issues`. |
| Two nodes write one `last()` field in one step | `GraphStateConflict` | `field` and `nodes`. |
| A run ends while a fan-in waits | `GraphJoinIncomplete` | |
| A node suspends with an interruption the graph did not register | `GraphInvalid` | `node`. |

Two ends are not failures, as for an Agent: the run reaching `maxSteps` is `stopped` with `reason` `"GraphStepLimit"`, and the `signal` aborting is `cancelled` with `reason` set to a string reason, else `"Cancelled"` (an `Error` reason records `"Cancelled"` too). Both have `error: null`.

Each graph error and `InvalidData` error here also has `details.step`. `details.issues` lists paths and expectations, never the values themselves.

`run()` rejects, and `stream()` throws, only when nothing ran or the run could not be stored. `stream()` throws when you call it, except that a resume by `runId` and a failing store throw while you iterate:

- invalid wiring or `maxSteps` (`GraphInvalid`), input (`InvalidData`, `target` `"input"`), context (`InvalidData`, `target` `"context"`) or options (`InvalidConfiguration`);
- a resume whose answers or checkpoint are rejected; see [Wait for a person](#wait-for-a-person). For a resume by `runId`, the stored run is read when iteration starts, so these errors come on the first iteration;
- a `signal` that was already aborted: core's `Cancelled`, and nothing is created or claimed;
- a store that fails: before `graph.started` when it cannot create or claim the run, or after it when a step write fails or it refuses the outcome even as `failed`.

The graph never retries by itself. A stored run that failed can be retried with [`{ recover }`](#store-runs), as an Agent retries a failed execution. To recover from an expected failure within the run, handle it inside the node and write the outcome to state, so a route can send the run to a fallback:

```ts
import type { NodeContext } from "@beavory/graph";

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

The field schemas compose one strict object schema, which is the run input's schema. You write no separate input schema:

```ts
import { append, END, Graph, last } from "@beavory/graph";
import { z } from "zod";

const ticket = new Graph({
  id: "ticket",
  state: {
    subject: last(z.string().min(1)),
    priority: last(z.number().int().min(1).max(3).default(2)),
    labels: append(z.string()),
  },
})
  .node("triage", () => ({}))
  .start("triage")
  .edge("triage", END);

const outcome = await ticket.run({ subject: "Login fails" });
// outcome.state → { subject: "Login fails", priority: 2, labels: [] }
```

- **Rejected input** rejects the call with `InvalidData` (`details.target` `"input"`) before anything runs. `{}` fails with the issue `subject: expected string`, and `{ subject: "x", labels: "bug" }` with `labels: expected array`, because an `append()` field's input is an array. A field the state does not have, or a required field set to `undefined`, is rejected too.
- **The schema's output is the input,** so defaults and transforms apply, as `priority` shows. Nodes read the output types.
- **`GraphInput<typeof ticket>`** is the input type callers pass: `{ subject: string; priority?: number; labels?: string[] }`.
- **`describe().inputJsonSchema`** is the composed schema's input side as JSON Schema, which the server and CLI use. A schema JSON Schema cannot represent, such as `z.date()`, throws `InvalidConfiguration` when you create the graph.

## Pass run context

Context is per-run data that is not state: the tenant, the user's plan, a request ID. Declare its schema with `contextSchema` and pass it with the `context` option; nodes read the parsed value as `ctx.context`:

```ts
import { END, Graph, last } from "@beavory/graph";
import { z } from "zod";

const tickets = new Graph({
  id: "tickets",
  state: { subject: last(z.string()), queue: last(z.string().optional()) },
  contextSchema: z.object({ tenantId: z.string(), plan: z.enum(["free", "pro"]).default("free") }),
})
  .node("assign", (s, ctx) => ({ queue: ctx.context.plan === "pro" ? `${ctx.context.tenantId}:priority` : "shared" }))
  .start("assign")
  .edge("assign", END);

const outcome = await tickets.run({ subject: "Login fails" }, { context: { tenantId: "acme", plan: "pro" } });
// outcome.state.queue → "acme:priority"
```

- **Required when the schema needs it.** On a new run, leaving out `context` is a type error when the schema's input has a required key, as on an Agent. A resume can leave it out: it keeps the checkpoint's.
- **Parsed when the call starts.** A context the schema rejects rejects the call with `InvalidData` (`details.target` `"context"`). The schema's output must be a JSON object.
- **No schema, no context.** Without a `contextSchema`, `ctx.context` is `null`, and passing `context` rejects with `InvalidConfiguration`. An Agent without a `contextSchema` accepts any JSON object as context; a graph does not.
- **Kept with the run.** The checkpoint and a stored run keep the parsed context. A resume without `context` runs with the checkpoint's; a resume with one runs with the new context, which replaces the stored run's.
- **`describe().contextJsonSchema`** is the schema's input side as JSON Schema, or `null`.

## Stream progress

`stream()` runs the graph and yields an event as the run starts, as each step starts and ends, as each node finishes, and for each `ctx.progress()`:

```ts
// src/stream.ts
import { report } from "./graph.js";

for await (const event of report.stream({ topic: "solid-state batteries" })) {
  if (event.type === "step.start") console.log(`\nstep ${event.step}:`, event.nodes.join(", "));
  if (event.type === "node.progress") process.stdout.write(String(event.progress));
  if (event.type === "graph.end") console.log("\n", event.outcome.status, event.outcome.state.summary);
}
```

The run starts with `graph.started`, then each step yields these events, in this order:

```ts
// { type: "graph.started", graphId: "report", runId: "…", startedAt: "…" }   once
// { type: "step.start", step: 0, nodes: ["research"] }
// { type: "node.progress", step: 0, node: "research", progress: "Solid-state" }   one per ctx.progress()
// { type: "node.end", step: 0, node: "research", update: { notes: "…", rounds: 1 } }
// { type: "step.end", step: 0, state: { topic: "…", notes: ["…"], rounds: 1, … } }
```

- The last event is `graph.suspended` or `graph.end`, each with the same `outcome` that `run()` resolves with. `graph.end` covers completed, stopped, failed and cancelled runs.
- `node.end` events come in the order nodes finish. `step.end` holds the state merged in node order.
- A step that pauses has `step.start` and a `node.end` for each node that returned an update, then `graph.suspended`. It has no `step.end`.
- Breaking out of the loop only stops reading, as with an [Agent stream](streaming.md): the run goes on to its end, and a store keeps its outcome. To stop the run, pass `{ signal }` and abort it, also after you left the loop; a stream you still read then ends with `graph.end` and a `cancelled` outcome.

### Typed progress

A node's `progressSchema` parses each `ctx.progress()` value, and `node.progress` events of that node carry the schema's output. Without one, a node may report any JSON value:

```ts
import { END, Graph, last, reduce } from "@beavory/graph";
import { z } from "zod";

const index = new Graph({
  id: "index",
  state: { files: last(z.array(z.string())), indexed: reduce(z.number().int(), (total, added) => total + added, 0) },
})
  .node(
    "scan",
    (s, ctx) => {
      s.files.forEach((file, position) => ctx.progress({ file, done: position + 1, total: s.files.length }));
      return { indexed: s.files.length };
    },
    { progressSchema: z.object({ file: z.string(), done: z.number().int(), total: z.number().int() }) },
  )
  .start("scan")
  .edge("scan", END);

for await (const event of index.stream({ files: ["a.md", "b.md"] })) {
  if (event.type === "node.progress" && event.node === "scan") console.log(`${event.progress.done}/${event.progress.total} ${event.progress.file}`);
}
```

- Checking `event.node` narrows `event.progress` to that node's schema output.
- A value the schema rejects, or one that is not JSON, makes `ctx.progress()` throw `InvalidData` (`details.target` `"progress"`, `details.node`) inside the node. A node that catches it keeps running; one that does not fails the run with that error.

## Wait for a person

A node pauses the run by returning `ctx.suspend(definition, payload)`. The definition says what the person sees, what the answer looks like and how it becomes a state update. Add an approval step to `report`:

```ts
// src/approval.ts
import { defineNodeInterruption } from "@beavory/graph";
import { z } from "zod";

export const approval = defineNodeInterruption({
  id: "report:approve",
  version: 1,
  payloadSchema: z.object({ summary: z.string() }),
  responseSchema: z.object({ approved: z.boolean() }),
  resolve: (answer) => ({ approved: answer.approved }),
});
```

The node sends the summary as the payload, which `payloadSchema` parses:

```ts
// src/nodes/approve.ts
import type { NodeContext } from "@beavory/graph";
import { approval } from "../approval.js";
import type { State } from "../state.js";

export function approve(state: Readonly<State>, ctx: NodeContext) {
  return ctx.suspend(approval, { summary: state.summary ?? "" });
}
```

Send a ready summary to `approve` instead of ending:

```ts
// src/routes.ts
import { END } from "@beavory/graph";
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
import { END, Graph } from "@beavory/graph";
import { approval } from "./approval.js";
import { analyze } from "./nodes/analyze.js";
import { approve } from "./nodes/approve.js";
import { research } from "./nodes/research.js";
import { AFTER_ANALYZE, afterAnalyze } from "./routes.js";
import { state } from "./state.js";

export const report = new Graph({ id: "report", state })
  .node("research", research)
  .node("analyze", analyze)
  .node("approve", approve)
  .interruption(approval)
  .start("research")
  .edge("research", "analyze")
  .edge("analyze", afterAnalyze, AFTER_ANALYZE)
  .edge("approve", END);
```

Now `run()` resolves with `status: "suspended"` once the summary is ready. Answer each interrupt with `{ resume }` as the first argument of `run()` or `stream()`:

```ts
// src/approve-run.ts
import { report } from "./graph.js";

const paused = await report.run({ topic: "solid-state batteries" });
if (paused.status === "suspended" && paused.checkpoint) {
  const [interrupt] = paused.interrupts;
  // interrupt → { id: "2:approve", node: "approve", definitionId: "report:approve", definitionVersion: 1,
  //               payload: { summary: "…" }, responseJsonSchema: { … } }
  const done = await report.run({ resume: { checkpoint: paused.checkpoint, answers: [{ interrupt: interrupt!, value: { approved: true } }] } });
  console.log(done.status, done.state.approved); // "completed" true
}
```

- **The node does not run again.** `responseSchema` parses the answer, and `resolve(answer, payload)` turns it into the node's update, which is checked like any other update. The graph merges it and continues. Put work that must happen after the answer in the next node, so it runs once.
- **Answers are records.** Each answer is `{ interrupt, value }`, and an interrupt from the outcome can be passed as is. On this graph, `paused.interrupts` narrows `payload` by `definitionId`, and `value` must fit the `responseSchema` input. The `definitionId` only selects the type: at run time an answer is matched by `interrupt.id` alone, as in core.
- **Interrupt IDs** are `<step>:<node>`. A resume needs exactly one answer per pending interrupt.
- **Payloads.** Without a `payloadSchema`, `ctx.suspend(definition)` takes no payload and the interrupt's `payload` is `null`. A payload the schema rejects makes `ctx.suspend()` throw `InvalidData` (`details.target` `"payload"`, `details.node`) inside the node, as `ctx.progress()` does. A `Suspend` you build yourself is held to the same schema.
- **Parallel steps.** If other nodes ran in the paused step, their updates wait in the checkpoint and merge together with the answers. They do not run again either.
- **Register it.** A node that suspends with an interruption the graph did not register with `.interruption()` fails the run with `GraphInvalid`.
- **Versions.** A checkpoint names the interruption's `id` and `version`. When the answer changes shape, add a new version and keep the old one registered until its paused runs are answered.
- **Keep checkpoints in the process.** A checkpoint is plain JSON that holds the whole state and context. Anyone who can edit it can change the state, so never accept one from a client. A [graph store](#store-runs) keeps it for you, and the server never sends it.

A resume is checked before anything runs, and a rejected one changes nothing, so you can answer again:

| Problem | Error |
| --- | --- |
| An answer names no pending interrupt | `InterruptNotFound` |
| An interrupt has no answer, or two | `InvalidConfiguration` |
| A `value` fails the `responseSchema` | `InvalidData`, `details.target` `"response"`, `details.interruptId` |
| The graph changed: another graph ID or checkpoint version, a pending node it no longer has, an interruption version no longer registered, a checkpoint context but no `contextSchema` now, or a `contextSchema` now but no checkpoint context and no new `context` | `ResumeIncompatible` |

A pending step already at `maxSteps` is not rejected: the resume ends `stopped` with reason `GraphStepLimit`, as an Agent resume past its `maxTurns` stops.

`stream({ resume })` starts with `graph.started`. A checkpoint resume gets a new `runId`, since nothing stores it. The paused step has no new `step.start`: each answered node yields `node.end` with the update from its answer, then the step yields `step.end`, and later steps follow as usual.

## Store runs

Pass `{ store }` to save a run in a `GraphStore` after every step. The checkpoint stays in the store, so a resume only needs the run ID:

```ts
// src/stored.ts
import { MemoryGraphStore } from "@beavory/graph";
import { approval } from "./approval.js";
import { report } from "./graph.js";

const store = new MemoryGraphStore();
const scope = { userId: "u1" };

const paused = await report.run({ topic: "solid-state batteries" }, { store, scope });

// Later, maybe in another request: read the run and answer it.
const run = await store.get("report", paused.runId, { scope });
if (run?.status === "suspended") {
  const answers = [{ interrupt: { id: run.interrupts[0]!.id, definitionId: approval.id }, value: { approved: true } }];
  const done = await report.run({ resume: { runId: run.runId, answers } }, { store, scope });
  console.log(done.status, done.state.approved); // "completed" true
}
```

The outcome is the same as without a store, and `graph.started` carries the stored run's `runId` and its `createdAt` as `startedAt`. A stored run's `interrupts` are untyped, so the answer names `definitionId: approval.id` to get the typed `value`. A stored run has a status:

| Status | Meaning |
| --- | --- |
| `running` | Created, claimed by a resume or recover, or between steps |
| `suspended` | Waiting for answers; `interrupts` lists them |
| `completed` | Finished; `state` is the final state |
| `stopped` | Reached `maxSteps`; `reason` is `"GraphStepLimit"` |
| `failed` | A node, route, update or the store failed; `error` says why and `reason` is its code |
| `cancelled` | The `signal` aborted; `reason` says why |

- **Options.** `runId` names the new run, so a retried call cannot create it twice (`GraphRunConflict`); without it, the store generates one. `scope` is stored with the run. Both need a `store`, or the call rejects with `InvalidConfiguration`. A resume names its run in `resume.runId`, never in the `runId` option.
- **What is stored.** The run keeps the input as the state schema's output and the parsed `context` (`null` without a `contextSchema`); a resume stores the context it ran with.
- **Failures are stored.** A failed run is saved with its error, and its outcome is `failed`. A stored run keeps its outcome's `reason` as well. Bad input, wiring, context or answers still reject, before a run is created or claimed, so nothing is stored for them.
- **One resume wins.** A resume claims the run before it continues. A second resume of the same run, or a resume of a run that is not `suspended`, rejects with `GraphRunConflict`. A run that does not exist in `scope` rejects with `GraphRunNotFound`.
- **Rejected resumes change nothing.** Every check in [Wait for a person](#wait-for-a-person) runs before the claim, so the run stays `suspended` and can be answered again.
- **Checkpoint resumes are not stored.** `{ resume: { checkpoint, answers } }` with a `store` rejects with `InvalidConfiguration`; resume a stored run by `runId`.
- **Scope.** `get()`, `list()`, `steps()`, `delete()` and a resume only find a run whose scope has every key of the query scope with the same value.
- **Reading runs.** `store.list({ graphId: "report", status: "suspended", scope })` pages through runs, newest created first (descending `createdAt`, then `runId`). `store.steps("report", runId, { scope })` returns each stored step with its nodes, updates and state.
- **Retry a failed run, or recover a crashed one.** `report.run({ recover: { runId } }, { store, scope })` continues a stored run from the step after its last stored one, as an Agent's `{ recover }` retries a failed execution. For a `failed` run, the step that failed runs again from the state before it. A run whose process died stays `running`: its writer renews a 5-minute lease (`leaseExpiresAt`) while it runs, and the recover can claim it once that expires. A live lease, a `completed`, `stopped` or `cancelled` run, or a second concurrent recover rejects with `GraphRunConflict`, and the old writer of a crashed run, if it still runs, stops at its next write; see [Recover a failed or crashed run](../reference/graph.md#recover-a-failed-or-crashed-run).
- **Outcomes the store refuses.** If the store cannot save the final state or checkpoint, for example because it is larger than the database accepts, the run is stored and reported as `failed` with the store's error. If the store cannot save even that, or a step write fails, the store's error rejects the call.

### Database stores

`MemoryGraphStore` loses its runs when the process exits. To keep them, use the graph store of a database package. Each one creates its tables or collections the first time it opens: `graph_runs` and `graph_steps`. If something of your own in the database already has one of these names, opening fails with `InvalidConfiguration`: set `namespace` for libSQL and MongoDB (`namespace: "app"` creates `app_graph_runs`), or another `schema` for PostgreSQL. You own the connection: `store.close()` leaves it open, and later calls on the store reject `Disposed`. Install `@beavory/graph` beside the database package.

With libSQL:

```ts
// src/store.ts
import Database from "libsql";
import { createLibsqlGraphStore } from "@beavory/libsql/graph";

const database = new Database("./graph.db");
export const store = await createLibsqlGraphStore({ database });
```

With PostgreSQL, pass a `pg` pool. Tables go in the `beavory` schema unless you pass `schema`:

```ts
import pg from "pg";
import { createPostgresqlGraphStore } from "@beavory/postgresql/graph";

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
export const store = await createPostgresqlGraphStore({ pool });
```

With MongoDB, pass a `Db`. MongoDB needs a replica set or a sharded deployment, because the store uses transactions:

```ts
import { MongoClient } from "mongodb";
import { createMongoDBGraphStore } from "@beavory/mongodb/graph";

const client = await new MongoClient(process.env.MONGODB_URL!).connect();
export const store = await createMongoDBGraphStore({ database: client.db("app") });
```

To keep runs somewhere else, implement the `GraphStore` interface and check it with `graphStoreConformance()` from `@beavory/graph/testing`; see [GraphStore](../reference/graph.md#graphstore).

## Types from the graph

Derive types from the graph value instead of writing type arguments:

| Type | Is |
| --- | --- |
| `GraphInput<typeof report>` | The run input: each field's schema input |
| `GraphState<typeof report>` | The state nodes read: each field's schema output |
| `GraphOutcome<typeof report>` | What `run()` resolves with, with typed `state` and `interrupts` |
| `GraphEvent<typeof report>` | A `stream()` event; `node.progress` narrows by `node` |
| `GraphInterruptOf<typeof report>` | One interrupt per registered interruption, narrowed by `definitionId` |
| `GraphAnswer<typeof report>` | One answer, with `value` typed by its interruption's `responseSchema` |

```ts
import type { GraphOutcome } from "@beavory/graph";
import { report } from "./graph.js";

export function summaryOf(outcome: GraphOutcome<typeof report>): string {
  return outcome.status === "completed" ? (outcome.state.summary ?? "") : "";
}
```

## Serve graphs over HTTP

Register each graph with its store on the `Beavory` runtime of [`@beavory/server`](server/index.md):

```ts
// src/index.ts
import { Beavory } from "@beavory/server";
import { report } from "./graph.js";
import { store } from "./store.js";

export default new Beavory({ graphs: [{ graph: report, store }] });
```

This adds `/api/graphs` routes to describe a graph, run or stream it, list its runs, read a run and its steps, abort and delete, in the caller's scope. `POST /api/graphs/:graphId/run` and `/stream` take the same body as `graph.run()` and `graph.stream()`: `{ input, options }` for a new run, or `{ resume: { runId, answers }, options }` to continue a suspended one, where `options` holds `runId` (new runs only), `maxSteps`, `scope` and `context`. The [HTTP API reference](../reference/http-api.md#graphs) lists every route. From [`@beavory/client`](client.md):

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
- **Abort and shutdown.** `POST .../runs/:runId/abort` stops a run with its `reason`, or `"Cancelled"` without one, and answers once it is stored as `cancelled`; the `run` request waiting on it answers the `cancelled` outcome, and its stream ends with one. It also cancels a `suspended` run, and a run whose process crashed once its lease expired, as an Agent abort cancels a stored execution. A run that ended, or that another process runs, answers 409 `GraphRunConflict`, as an ended Agent execution answers 409, and an unknown one 404. An abort that arrives while the request is still claiming its run waits for the run to start; one that arrives before a new run is stored answers 404. `beavory.shutdown()` cancels runs still in progress with the reason `Beavory is shut down` and waits until they are stored as `cancelled`; waiting `run` requests answer the `cancelled` outcome. It never closes your stores.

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
- `resume` and `runs` start a new process, so they need a database store. Runs in `MemoryGraphStore` end with the process.
- A failed run or any error exits with code 1.

Paste the Mermaid text from `draw`, or from `report.toMermaid()`, into [mermaid.live](https://mermaid.live) to see the graph. Solid arrows are fixed edges and dashed arrows are route targets.

## Test a graph

Because routes and nodes are plain functions in their own files, you can test each part on its own. A route is a pure function of the state:

```ts
// test/routes.test.ts
import { END } from "@beavory/graph";
import { expect, test } from "vitest";
import { afterAnalyze } from "../src/routes.js";

const base = { topic: "x", notes: [], summary: undefined, approved: undefined };

test("goes back to research until the notes are ready", () => {
  expect(afterAnalyze({ ...base, rounds: 1, ready: false })).toBe("research");
  expect(afterAnalyze({ ...base, rounds: 3, ready: false })).toBe(END);
});
```

To run the whole graph without a model, replace the shared model with a `MockModel` from `@beavory/core/testing`. Its responses play in order, one per model call:

```ts
// test/report.test.ts
import { expect, test, vi } from "vitest";
import { report } from "../src/graph.js";

vi.mock("../src/model.js", async () => {
  const { MockModel } = await import("@beavory/core/testing");
  return {
    model: new MockModel([
      { text: "Fact one." },
      { text: "NEED MORE" },
      { text: "Fact two." },
      { text: "Both facts, in one paragraph." },
    ]),
  };
});

test("researches twice, then asks for approval", async () => {
  const paused = await report.run({ topic: "solid-state batteries" });
  expect(paused).toMatchObject({ status: "suspended", state: { rounds: 2, ready: true } });
  const answers = [{ interrupt: paused.interrupts[0]!, value: { approved: true } }];
  const done = await report.run({ resume: { checkpoint: paused.checkpoint!, answers } });
  expect(done.state.approved).toBe(true);
});
```

See [Testing](../reference/testing.md) for `MockModel`, including scripted tool calls and errors.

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
| Give every node per-run data that is not state | `contextSchema` on the graph, `{ context }` on the call |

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
| Pauses for a person | A tool that suspends, answered through the Agent | `ctx.suspend()` in a node, answered with `{ resume }` |
| Progress you can store and list | Threads, with a Controller and storage | Runs and steps, with a `GraphStore` |

Combine them: let a node call an Agent for the part that needs judgment, and keep the order of the work in the graph.

### Route or logic inside a node?

| Put it in a route when | Put it in a node when |
| --- | --- |
| It chooses which node runs next | It computes a value other steps read |
| It reads state and nothing else | It needs I/O, an Agent call or `await` |
| You want it drawn as a branch in `toMermaid()` and visible as its own step | The choice only changes how the node does its own work |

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

The [`@beavory/graph` reference](../reference/graph.md) lists every export, event, run status and error code.
