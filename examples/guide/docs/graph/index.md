---
title: Graphs overview
description: "The problems a graph solves, a first workflow, and how a run executes."
---
# Graphs overview

A graph runs a workflow as a set of steps, called nodes, that share one typed state. A node can call an Agent, run plain TypeScript or wait for a person's answer. Edges and routes between the nodes decide what runs next, so the order of the work is fixed in your code instead of being left to a model.

`@beavory/graph` needs no Controller or Session. A node calls an Agent the same way any other code does. You can run a graph in a script, store its runs in a database, serve it over HTTP and run it from the CLI.

## What you can build

Find the shape that looks like your problem. Each one links to a complete example with code that you can step through.

### Chain: the same steps, in the same order

"Load the ticket, let an Agent write a reply, save it as a draft." Each step uses the result of the one before.

```mermaid
%% Load the ticket, write a reply, save the draft.
flowchart LR
  load["Load ticket"] --> write["Write reply"]
  write --> save["Save draft"]
```

[Build a chain](state-and-nodes.md#chain)

### Routing: different cases need different work

"A refund, a bug report and a question all arrive in one inbox." A step classifies the email, and your code picks what runs next. When the classifier is not sure, a person takes over.

```mermaid
%% Classify an email, then handle it as a refund, a bug, a question, or hand it to a person.
flowchart LR
  classify["Classify email"] -.-> refund["Start refund"]
  classify -.-> bug["Open issue"]
  classify -.-> question["Answer question"]
  classify -.-> person["Ask a person"]
```

[Build a router](state-and-nodes.md#routing)

### Parallel: several jobs that do not need each other

"Check a pull request for security, tests and performance." Run them at the same time (fan-out), then combine the results when all have finished (fan-in). You wait for the slowest one, not for the sum.

```mermaid
%% Three reviews run at the same time and lead to one summary.
flowchart LR
  diff["Pull request"] --> security["Security"]
  diff --> tests["Tests"]
  diff --> performance["Performance"]
  security --> summary["One comment"]
  tests --> summary
  performance --> summary
```

[Run steps in parallel](state-and-nodes.md#parallel)

### Loop: try, check, try again

"The Agent writes SQL, and the database says the column does not exist." Send the error back and let the Agent fix its query, up to a limit you set.

```mermaid
%% Write SQL, run it, and go back when it fails.
flowchart TD
  write["Write SQL"] --> run["Run query"]
  run -. "failed" .-> write
  run -. "worked" .-> rows["Return rows"]
```

[Build a loop](state-and-nodes.md#loop)

### Approval: a person decides before it goes on

"Nobody publishes a report before an editor has read it." The run pauses, for a minute or a week, and continues with the answer. With a store, it survives a restart in between.

```mermaid
%% Write a report, wait for an editor, then publish it.
flowchart LR
  write["Write report"] --> approve(["Wait for editor"])
  approve --> publish["Publish"]
```

[Pause for a person](suspend-and-resume.md#wait-for-a-person)

### All of them in one graph

Real workflows mix these shapes. This one answers a customer: it routes the message, looks things up in parallel, checks its own draft in a loop, and asks a person before money moves.

```mermaid
%% A customer message is routed; a question is answered from two lookups and a checked draft, a refund waits for approval.
flowchart TD
  classify["Classify message"] -. "question" .-> order["Load order"]
  classify -. "question" .-> docs["Search help pages"]
  classify -. "refund" .-> approve(["Wait for approval"])
  order --> both(["both finished"])
  docs --> both
  both --> write["Write reply"]
  write --> check["Check reply"]
  check -. "not good enough" .-> write
  check -. "good" .-> send["Send reply"]
  approve --> refund["Pay refund"]
```

A solid arrow always runs. A dashed arrow is a choice your code makes from the state. All diagrams on these pages read this way.

## Quickstart

This graph, `report`, researches a topic with one Agent and summarizes the notes with a second one. If the notes are too thin, it goes back to research:

```mermaid
%% The report graph: research, then analyze, which goes back to research or ends.
%% run Needs a second round
%% step research | topic = "solid-state batteries"; notes = ["The electrolyte is solid, not liquid."]; rounds = 1 | The researcher adds its first notes.
%% step analyze | topic = "solid-state batteries"; notes = ["The electrolyte is solid, not liquid."]; rounds = 1; summary = "NEED MORE"; ready = false | The notes are too thin. ready is false and rounds is 1, so the route picks research again.
%% step research | topic = "solid-state batteries"; notes = ["The electrolyte is solid, not liquid.", "It does not burn, but costs more to make."]; rounds = 2; summary = "NEED MORE"; ready = false | A new step runs the same node. append() keeps the first notes and adds the new ones.
%% step analyze | topic = "solid-state batteries"; notes = ["The electrolyte is solid, not liquid.", "It does not burn, but costs more to make."]; rounds = 2; summary = "Solid-state batteries are safer than liquid ones, but cost more to make."; ready = true | Now the notes are enough. The route returns END.
%% end done | topic = "solid-state batteries"; notes = ["The electrolyte is solid, not liquid.", "It does not burn, but costs more to make."]; rounds = 2; summary = "Solid-state batteries are safer than liquid ones, but cost more to make."; ready = true | No node is left to run, so the run is completed.
%% run Enough after one round
%% step research | topic = "solid-state batteries"; notes = ["The electrolyte is solid. It does not burn, but costs more to make."]; rounds = 1 | The researcher adds its first notes.
%% step analyze | topic = "solid-state batteries"; notes = ["The electrolyte is solid. It does not burn, but costs more to make."]; rounds = 1; summary = "Solid-state batteries are safer than liquid ones, but cost more to make."; ready = true | The notes are enough. ready is true, so the route returns END.
%% end done | topic = "solid-state batteries"; notes = ["The electrolyte is solid. It does not burn, but costs more to make."]; rounds = 1; summary = "Solid-state batteries are safer than liquid ones, but cost more to make."; ready = true | The run is completed after two steps.
flowchart TD
  start(["start"]) --> research
  research --> analyze
  analyze -. "needs more notes" .-> research
  analyze -. "ready, or 3 rounds" .-> done(["end"])
```

On the Beavory website, press **Next step** to follow an example run: which nodes run together, which way it goes and what the state holds after each step.

Install the package in a project created with `npx @beavory/cli new` (see [Installation](../installation.md)):

```npm
npm install @beavory/graph
```

Put each part in its own file, then compose the graph at the end:

```files
src/
├── state.ts
├── model.ts
├── nodes/
│   ├── research.ts
│   └── analyze.ts
├── routes.ts
├── graph.ts
└── run.ts
```

| File | What it does |
| --- | --- |
| `state.ts` | Declares the state fields and the types nodes use |
| `model.ts` | Creates the model the Agents share |
| `nodes/research.ts` | Calls an Agent and streams its text |
| `nodes/analyze.ts` | Calls an Agent and decides if the notes are enough |
| `routes.ts` | Decides where the graph goes after `analyze` |
| `graph.ts` | Wires the nodes together with `new Graph(...)` |
| `run.ts` | Runs the graph once |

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
| A model that picks tools in a loop until it is done | An [Agent](../agents/index.md) on its own |
| A conversation that continues across messages | A [Session](../sessions/index.md) |
| Fixed steps, branches you decide, checks that run in parallel, a person's approval, runs you can list and resume later | A graph |

The two work together: each node that needs a model calls an Agent, and the graph decides what happens around those calls. See [Choosing the right pattern](state-and-nodes.md#choose-a-pattern) for more detailed comparisons.

## How a run executes

Read this part when you need to know exactly what runs when, for example to understand a trace or a stored run.

### Step by step

```mermaid
%% How a run executes: each step runs its nodes, merges their updates and picks the next nodes, until none is left.
flowchart TD
  input["Input and context are checked"] --> begin["Start a step"]
  begin --> nodes["Run its nodes together"]
  nodes -->|"all finished"| merge["Merge their updates into the state"]
  merge --> next["Edges and routes pick the next nodes"]
  next -->|"there are nodes"| begin
  next -->|"no node is left"| completed(["completed"])
  begin -->|"maxSteps used"| stopped(["stopped"])
  nodes -->|"a node asks a person"| suspended(["suspended"])
  nodes -->|"a node throws"| failed(["failed"])
```

1. **Before anything runs.** `run()` and `stream()` check the wiring (a start exists, every edge points to a known node, every node has an outgoing edge), the options and the `signal`, then parse the input and the [context](#pass-run-context). A resume checks its checkpoint and answers instead of the input. Any error here rejects `run()`, and `stream()` throws when you call it, except for a resume by `runId`: it reads the stored run when iteration starts, so `stream()` throws the store's and the answers' errors on the first iteration.
2. **Initial state.** Each input field is the schema's output. Every other field starts at its reducer's initial value.
3. **Start.** The run emits `graph.started` with its `runId` and `startedAt`.
4. **Start a step.** If the run has already used `maxSteps` steps, it ends `stopped` with reason `GraphStepLimit`. Otherwise it emits `step.start` with the nodes of the step.
5. **Run the nodes.** Every node of the step starts at once with the same frozen snapshot. Each one that finishes emits `node.end` with its update, in the order they finish. The first node that throws aborts its siblings through `ctx.signal` and fails the run.
6. **Pause, if asked.** If any node returned `ctx.suspend()`, the run waits for the other nodes of the step, then ends with `graph.suspended`. The updates of the step are kept in the checkpoint, not merged, but they are checked as a merge would check them: an invalid update or two writes to one `last()` field fail the run instead of pausing it.
7. **Merge.** Each update is parsed by the field schemas, then merges in the order the nodes were added, and the step emits `step.end` with the new state.
8. **Pick the next step.** Each node's fixed edges and routes run on the merged state. A fan-in whose sources have all finished adds its target. Nodes that several edges point to run once.
9. **End.** When the next step has no nodes, the run ends with `graph.end` and a `completed` outcome. Otherwise it goes back to 4. A failure or an abort at any point after 3 also ends with `graph.end`, with a `failed` or `cancelled` outcome.

### End a run

`END` is a target, not a node. Use it in a fixed edge, `.edge("decide", END)`, or return it from a route. It ends that branch. The run completes when no node is left to run, so with parallel branches the run continues until every branch has ended.

#### The outcome

`run()` resolves with one outcome, and the last event of `stream()` carries the same one. Its `status` says how the run ended, and `reason` why, with the same values an [Agent outcome](../agents/index.md#how-an-execution-runs) uses; an Agent's `interrupted` has no graph equivalent:

| `status` | When | What you have |
| --- | --- | --- |
| `"completed"` | No node was left to run | `state` is the final state; `reason` and `error` are `null` |
| `"suspended"` | A node is [waiting for a person](suspend-and-resume.md#wait-for-a-person) | `interrupts` lists what it waits for, `checkpoint` continues it, `endedAt` is `null` |
| `"stopped"` | The run reached `maxSteps` | `reason` is `"GraphStepLimit"`, `error` is `null`; `state` is the state after the last step |
| `"failed"` | A node, route, reducer or update failed | `error` says why and `reason` is its code; `state` is the state before the step that failed. See [Handle failures](errors.md#handle-failures) |
| `"cancelled"` | The `signal` aborted after the run started | `reason` is a string abort reason, else `"Cancelled"`, as an Agent records it; `error` is `null`; `state` is the state before the step that was running |

`run()` resolves in all of these cases, so check `status` before you use the state. It rejects only when nothing ran or the run could not be stored; see [Handle failures](errors.md#handle-failures).

## Input and run context

The state is what the workflow is about. A database client, a user ID or a tenant is something its nodes need to do their work, and goes in the context.

### Validate input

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

### Pass run context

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

## Types from the graph

You declare the state once, with Zod. TypeScript takes the other types from it.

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

## In this section

| Page | What it covers |
| --- | --- |
| [Nodes and routes](state-and-nodes.md) | Build a workflow from steps in order, branches, loops, parallel steps and Agents. |
| [Streaming](streaming.md) | Follow a run step by step, and send typed progress from a node. |
| [Suspend and resume](suspend-and-resume.md) | Pause a graph for a person's answer, and continue the run with it. |
| [Errors and retries](errors.md) | What happens when a node fails, and how to retry a failed run. |
| [Store runs](storage.md) | Save a run after every step, so it survives a restart. |
| [Server and CLI](server-and-cli.md) | Start graphs over HTTP or from the command line. |
| [Test a graph](testing.md) | Test nodes, routes and whole runs without a real model. |

## Next steps

| Goal | Start here |
| --- | --- |
| Give a node's Agent tools | [Tools](../agents/tools.md) |
| Show an Agent's text as it streams | [Streaming](../agents/streaming.md) |
| Serve graphs beside your Agents | [Server](../server/index.md) |
| Call graphs from a browser or another service | [Client](../client/index.md) |
| Route on a typed classification | [TypeSafe](../typesafe/index.md) |
| Keep runs in PostgreSQL or MongoDB | [Storage](../../integrations/storage.md) |
| Every CLI command and flag | [Graph reference: CLI](../../reference/graph.md#cli) |
| Write your own `GraphStore` | [GraphStore](../../reference/graph.md#graphstore) and its conformance suite |

The [`@beavory/graph` reference](../../reference/graph.md) lists every export, event, run status and error code.
