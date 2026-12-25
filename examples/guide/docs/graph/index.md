---
title: Graphs overview
description: "Run steps in an order you decide: a first graph with two Agents and a loop."
---

# Graphs overview

A graph runs a workflow as a set of steps, called nodes, that share one typed state. A node can call an Agent, run plain TypeScript or wait for a person's answer. Edges and routes between the nodes decide what runs next, so the order of the work is fixed in your code instead of being left to a model.

`@beavory/graph` needs no Controller or Session. A node calls an Agent the same way any other code does. You can run a graph in a script, store its runs in a database, serve it over HTTP and run it from the CLI.

## Quickstart

This graph, `report`, researches a topic with one Agent and summarizes the notes with a second one. If the notes are too thin, it goes back to research. Install the package in a project created with `npx @beavory/cli new` (see [Installation](../installation.md)):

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

`run()` resolves with the run's outcome: `graphId`, `runId`, `status`, the whole `state` at the end, `interrupts`, `checkpoint`, `error`, `startedAt` and `endedAt`. See [The outcome](execution.md#the-outcome).

To start from one file instead, `npx @beavory/cli g graph review` writes a small graph to `src/graphs/review.ts` and prints how to register it.

## When to use a graph

Use a graph when you know the steps and their order, and want each one to be a function you can read, test and resume. Use an Agent on its own when the model should decide what to do next.

| You need | Use |
| --- | --- |
| A model that picks tools in a loop until it is done | An [Agent](../agents/index.md) on its own |
| A conversation that continues across messages | A [Session](../sessions/index.md) |
| Fixed steps, branches you decide, checks that run in parallel, a person's approval, runs you can list and resume later | A graph |

The two work together: each node that needs a model calls an Agent, and the graph decides what happens around those calls. See [Choosing the right pattern](patterns.md#choosing-the-right-pattern) for more detailed comparisons.

## In this section

| Page | What it covers |
| --- | --- |
| [State, nodes and routes](state-and-nodes.md) | Declare what the steps share, and write nodes that return updates. |
| [Sequential steps](sequential.md) | Run one node after another. |
| [Conditional routes](conditional.md) | Choose the next node from the state. |
| [Loops](loops.md) | Repeat nodes until the result is good enough, with a limit. |
| [Parallel steps](parallel.md) | Run nodes at the same time and wait for all of them. |
| [Agents in a graph](agents.md) | Call Agents from nodes, and mix them with plain TypeScript. |
| [How a run executes](execution.md) | The order of a run, how it ends and what the outcome holds. |
| [Input and run context](context-and-input.md) | Check a run's input, and pass data to nodes that is not part of the state. |
| [Stream progress](streaming.md) | Follow a run step by step, and send typed progress from a node. |
| [Suspend and resume](suspend-and-resume.md) | Pause a graph for a person's answer, and continue the run with it. |
| [Errors and retries](errors.md) | What happens when a node fails, and how to retry a failed run. |
| [Store runs](storage.md) | Save a run after every step, so it survives a restart. |
| [Types from the graph](types.md) | Use a graph's input, state and outcome types in your own code. |
| [Server and CLI](server-and-cli.md) | Start graphs over HTTP or from the command line. |
| [Test a graph](testing.md) | Test nodes, routes and whole runs without a real model. |
| [Choose a pattern](patterns.md) | Decide between a graph and an Agent, a route and a node, one node and two. |

## Next steps

| Goal | Start here |
| --- | --- |
| Give a node's Agent tools | [Tools](../agents/tools/index.md) |
| Show an Agent's text as it streams | [Streaming](../agents/streaming.md) |
| Serve graphs beside your Agents | [Server](../server/index.md) |
| Call graphs from a browser or another service | [Client](../client/index.md) |
| Route on a typed classification | [TypeSafe](../typesafe/index.md) |
| Keep runs in PostgreSQL or MongoDB | [Storage](../../integrations/storage.md) |
| Every CLI command and flag | [Graph reference: CLI](../../reference/graph.md#cli) |
| Write your own `GraphStore` | [GraphStore](../../reference/graph.md#graphstore) and its conformance suite |

The [`@beavory/graph` reference](../../reference/graph.md) lists every export, event, run status and error code.
