---
title: Nodes and routes
description: "Build a workflow from steps in order, branches, loops, parallel steps and Agents."
---
# Nodes and routes

A graph has three parts: a state that all steps share, nodes that do the work, and edges or routes that choose the next node.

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
- **State is JSON.** Schema outputs must be JSON (strings, numbers, booleans, `null`, arrays and plain objects), because runs are [stored](storage.md#use-a-graph-store) and [checkpointed](suspend-and-resume.md#wait-for-a-person). Keep Dates, class instances and functions out of it.
- **`resume` and `recover` are reserved.** `run({ resume })` continues a paused run and `run({ recover })` a crashed or failed one, so no field can have those names: `new Graph()` throws `GraphInvalid`.

### Nodes return updates

A node is a function `(state, ctx) => update`, sync or async. It reads a frozen snapshot of the state and returns only the fields it changes. It never mutates the state; the graph merges the update after the step.

- Returning nothing, or `{}`, changes nothing.
- An update that is not an object, writes a field that is not in the state, or fails a field's schema fails the run with core's `InvalidData` (`details.target` `"update"`, `details.node`).
- `ctx.signal` aborts when the run is cancelled or another node of the same step fails. Pass it to every Agent call and `fetch`.
- `ctx.progress(value)` sends a live value to [`stream()`](streaming.md#read-a-runs-events) as a `node.progress` event. `ctx.step` is the step index, from 0. `ctx.context` is the [run context](index.md#pass-run-context).
- `ctx.suspend(definition, payload)` pauses the run for a person; see [Wait for a person](suspend-and-resume.md#wait-for-a-person).

### Routes are synchronous, pure functions

A route reads the state and returns the name of the next node. You pass it to `.edge(from, route, targets)` with the list of every target it may return. Write it as a named function next to that list, as `routes.ts` does:

- Typing the return as `(typeof TARGETS)[number]` lets TypeScript reject a target that is not in the list.
- The graph calls a route synchronously and does not await it. Do slow work, such as an Agent call or a database query, in a node and store the result in state. The route then only reads it, as `afterAnalyze` reads `ready`.
- Keep routes pure: no writes, no network, no randomness. A route has no way to return an update, and a pure route is a one-line test.

### Steps

A graph runs in steps. In each step, every node that is ready runs at the same time on the same snapshot. When they have all finished, their updates merge in the order you added the nodes with `.node()`, not the order they finished. The routes and edges of those nodes then pick the nodes of the next step. [How a run executes](index.md#step-by-step) walks through it in detail.

## Sequential steps

The simplest graph is a line: load the ticket, write the reply, save it.

Use a fixed edge, `.edge(from, to)`, when one node always runs after another.

```mermaid
%% Two steps in a line: trim, then split.
%% run Example
%% step trim | text = "hello graph world"; words = []; count = 0 | trim returns only text. The other fields keep their start values.
%% step split | text = "hello graph world"; words = ["hello", "graph", "world"]; count = 3 | split reads the trimmed text, because the update of trim was merged first.
%% end done | text = "hello graph world"; words = ["hello", "graph", "world"]; count = 3 | END: no node is left, so the run is completed.
flowchart LR
  start(["start"]) --> trim
  trim --> split
  split --> done(["end"])
```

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

**Output structure**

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

The outcome holds the state at the end. To see each step's nodes, updates and merged state, read [`stream()`](streaming.md#read-a-runs-events), or [store the run](storage.md#use-a-graph-store) and read its steps.

**Key points**

- `split` reads the trimmed text because the update of step 0 merged before step 1 started.
- `text` needs no `!`: `last(z.string())` is required in the run input, so nodes read it as a `string`.
- Add a node with `.node()` before any edge that names it. Node names are checked by TypeScript, so a typo in an edge does not compile.
- Every node needs an outgoing edge, even if it is only `END`. A node without one rejects the call with `GraphInvalid` before anything runs.

## Conditional routes

Many workflows split: a large refund needs a manager, a small one does not. A route makes that choice in your code.

Use a route when the next node depends on the state: an amount over a limit, a classifier's answer, a check that failed.

```mermaid
%% After price, a large order goes to review first; a small one goes straight to ship.
%% run Large order: 250
%% step price | amount = 250; log = ["priced"] | 250 is over 100, so the route picks review.
%% step review | amount = 250; log = ["priced", "reviewed"] | A fixed edge leads from review to ship.
%% step ship | amount = 250; log = ["priced", "reviewed", "shipped"] | A fixed edge leads from ship to END.
%% end done | amount = 250; log = ["priced", "reviewed", "shipped"] | Three steps ran.
%% run Small order: 40
%% step price | amount = 40; log = ["priced"] | 40 is not over 100, so the route picks ship. review never runs.
%% step ship | amount = 40; log = ["priced", "shipped"] | A fixed edge leads from ship to END.
%% end done | amount = 40; log = ["priced", "shipped"] | Two steps ran.
flowchart LR
  start(["start"]) --> price
  price -. "amount over 100" .-> review
  price -. "100 or less" .-> ship
  review --> ship
  ship --> done(["end"])
```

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

**Output structure**

```ts
// large.state → { amount: 250, log: ["priced", "reviewed", "shipped"] }
// small.state → { amount: 40, log: ["priced", "shipped"] }
```

**Key points**

- A route runs after its node's step, on the state with that step's updates merged.
- It returns one target, `END`, or an array of targets to run together in the next step. An empty array ends that branch.
- The target list is checked while the run executes. A route that returns a target outside it fails the run with `GraphUnknownNode`. `toMermaid()` and `npx @beavory/cli graph draw` draw each listed target as a dashed arrow.
- A node can have a fixed edge and a route at the same time; the next step runs the targets of both.

## Loops

Research that is too thin should go back for another round. A loop does that, and a counter keeps it from running forever.

A route that returns an earlier node makes a loop. Keep a counter in state and stop at a limit, as the [quickstart](index.md#quickstart) does with `rounds`:

```mermaid
%% Improve runs again until the draft is good enough or it has tried 5 times.
%% run Example
%% step improve | quality = 1; attempts = 1 | Quality 1 is below 3, so the route returns improve.
%% step improve | quality = 2; attempts = 2 | Still below 3. The same node runs again in a new step.
%% step improve | quality = 3; attempts = 3 | Quality 3 is good enough, so the route returns END.
%% end done | quality = 3; attempts = 3 | The loop ended after three steps, before the limit of 5.
flowchart LR
  start(["start"]) --> improve
  improve -. "not good enough" .-> improve
  improve -. "good, or 5 tries" .-> done(["end"])
```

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

**Output structure**

```ts
// outcome.state → { quality: 3, attempts: 3 }
// three steps ran, each with ["improve"]
```

**Key points**

- Each pass through the loop is a new step, with its own `step.start` and `step.end` events and its own stored step.
- A loop that never ends stops when the run reaches `maxSteps` steps, 25 by default: the outcome is `stopped` with `reason` `"GraphStepLimit"`, as an Agent stops at a limit. Pass `{ maxSteps }` in the options of `run()` or `stream()` to change it. The limit counts every step of the run, including the ones before a resume.
- Use your own counter for the normal exit, as `afterImprove` does with `MAX_ATTEMPTS`, and keep `maxSteps` as the safety net. A run that hits the step limit stops; a route that returns `END` completes.

## Parallel steps

Steps that don't need each other's results can run together, which makes the whole run faster.

An edge to an array of nodes runs them in the same step. An edge from an array, called a fan-in, waits for all of them:

```mermaid
%% Two checks run at the same time; decide runs once both have finished.
%% run Text with an ID number
%% step checkPii, checkLength | text = "Call me at 123-45-6789"; findings = ["pii"] | Fan-out: both start at once and read the same state. Their updates merge when both have finished.
%% step decide | text = "Call me at 123-45-6789"; findings = ["pii"]; verdict = "reject" | Fan-in: both checks are done, so decide runs once and sees every finding.
%% end done | text = "Call me at 123-45-6789"; findings = ["pii"]; verdict = "reject" | Three nodes ran in two steps.
%% run Clean text
%% step checkPii, checkLength | text = "Hello"; findings = [] | Fan-out: both start at once. Neither finds a problem.
%% step decide | text = "Hello"; findings = []; verdict = "accept" | Fan-in: decide runs once, with no findings.
%% end done | text = "Hello"; findings = []; verdict = "accept" | Three nodes ran in two steps.
flowchart TD
  start(["start"]) --> checkPii
  start --> checkLength
  checkPii --> join(["both finished"])
  checkLength --> join
  join --> decide
  decide --> done(["end"])
```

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

**Output structure**

```ts
// outcome.state → { text: "Call me at 123-45-6789", findings: ["pii"], verdict: "reject" }
// step 0 ran ["checkPii", "checkLength"], step 1 ran ["decide"]
```

**Key points**

- **Fan-out.** `.start([a, b])`, `.edge(x, [a, b])` or a route that returns `[a, b]` runs `a` and `b` in the same step. They read the same snapshot, so neither sees the other's update.
- **Fan-in.** `.edge([a, b], c)` runs `c` once both have finished, however many steps each branch takes. A fan-in needs at least two sources. A run that ends while a fan-in still waits for a source fails with `GraphJoinIncomplete`.
- **Shared fields.** Two nodes that write the same `last()` field in one step fail the run with `GraphStateConflict`. Use `append()` or `reduce()` for fields that parallel nodes share, as `findings` does.
- **Order.** Updates merge in the order the nodes were added, so `findings` has the same order on every run, however fast each check is.
- **One run per step.** If two nodes both lead to the same node, it runs once in the next step.

### Branches of different lengths

A branch can take more steps than another. The fan-in waits for the longest one:

```mermaid
%% Translate and review run in one branch, spellcheck in the other; publish waits for both.
%% run Example
%% step load | text = "Hello"; log = ["loaded"] | The edge leads to two nodes, so both run in the next step.
%% step translate, spellcheck | text = "Hello"; log = ["loaded", "translated", "spelling ok"] | Fan-out: both run together. The short branch is now finished.
%% step review | text = "Hello"; log = ["loaded", "translated", "spelling ok", "reviewed"] | Only the long branch has work left. The fan-in waits, and publish does not start yet.
%% step publish | text = "Hello"; log = ["loaded", "translated", "spelling ok", "reviewed", "published"] | Fan-in: both branches are done, so publish runs once.
%% end done | text = "Hello"; log = ["loaded", "translated", "spelling ok", "reviewed", "published"] | Five nodes ran in four steps.
flowchart LR
  start(["start"]) --> load
  load --> translate
  load --> spellcheck
  translate --> review
  review --> join(["both finished"])
  spellcheck --> join
  join --> publish
  publish --> done(["end"])
```

```ts
import { append, END, Graph, last } from "@beavory/graph";
import { z } from "zod";

const publishing = new Graph({ id: "publishing", state: { text: last(z.string()), log: append(z.string()) } })
  .node("load", () => ({ log: "loaded" }))
  .node("translate", () => ({ log: "translated" }))
  .node("review", () => ({ log: "reviewed" }))
  .node("spellcheck", () => ({ log: "spelling ok" }))
  .node("publish", () => ({ log: "published" }))
  .start("load")
  .edge("load", ["translate", "spellcheck"])
  .edge("translate", "review")
  .edge(["review", "spellcheck"], "publish")
  .edge("publish", END);

const outcome = await publishing.run({ text: "Hello" });
```

`.edge(["review", "spellcheck"], "publish")` is one fan-in with two sources. Two separate edges, `.edge("review", "publish")` and `.edge("spellcheck", "publish")`, would not wait: `publish` would run once after `spellcheck` and again after `review`.

## Agents in a graph

A graph fixes the order of the work. Inside a step, an Agent can still decide how to do it.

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
- **Status.** An execution that ends early has `result.status` `"stopped"` (a limit ended it) or `"suspended"` (a tool is waiting for an answer). The graph cannot answer an Agent's tool interruption. Check the status and throw, or route on it. For an approval step, use a [graph interruption](suspend-and-resume.md#wait-for-a-person) instead of a tool that waits.
- **No memory between calls.** Each call is a new execution. Put everything the Agent needs into the prompt from state, as `research` does with the notes it already has.

A good split is to let the Agent produce text and a plain node or route make the decision: `analyze` turns the answer into `ready`, and `afterAnalyze` reads `ready`.

## Choose a pattern

Most workflows can be built in several ways. These tables help you pick the simple one.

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
