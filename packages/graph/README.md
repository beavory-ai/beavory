# @beavory/graph

Run workflows as a graph of steps.

- **Steps.** A step is any async function: plain TypeScript, or code that calls an Agent.
- **State.** State is typed, and each field has its own merge rule.
- **Wiring.** Edges can be fixed, conditional, fan-out and fan-in, and loops are allowed.
- **Pausing.** A node can suspend the graph until a person answers. Resuming never runs that node again.

Runs execute in steps. All ready nodes run concurrently on one snapshot of the state. Their updates then merge in node definition order, so the result does not depend on timing. The first node failure cancels sibling nodes and determines the outcome's error.

## Install

Requires Node.js >=24.22.1:

```sh
npm install @beavory/core @beavory/graph zod
```

## Define and run

```ts
import { append, END, Graph, last } from "@beavory/graph";
import { z } from "zod";

const graph = new Graph({ id: "triage", state: { text: last(z.string()), tags: append(z.string()) } })
  .node("pii", (s) => (/\d{3}-\d{2}-\d{4}/.test(s.text) ? { tags: "pii" } : {}))
  .node("lang", (s) => ({ tags: /[à-ỹ]/i.test(s.text) ? "vi" : "en" }))
  .node("route", () => ({}))
  .edge(["pii", "lang"], "route")
  .edge("route", END)
  .start(["pii", "lang"]);

const outcome = await graph.run({ text: "xin chào" });
for await (const event of graph.stream({ text: "hello" })) console.log(event.type);
console.log(graph.toMermaid());
```

`run` resolves with one `GraphOutcome`: `graphId`, `runId`, `status` (`completed`, `suspended`, `failed` or `cancelled`), `state`, `interrupts`, `checkpoint` (set only when suspended), `error`, `startedAt` and `endedAt` (null while suspended). `stream` yields `graph.started`, then `step.start`, `node.progress`, `node.end` and `step.end` for each step, and ends with one `graph.suspended` or `graph.end` that carries the same outcome. A node that throws, an invalid update (also in a step that suspends), a step limit or an aborted `signal` ends the run `failed` or `cancelled` with an `error`; `run` resolves with it. A cancelled run's `error.code` is core's `Cancelled`. Invalid wiring, options, input, context or answers, and a `signal` already aborted (core's `Cancelled`), reject before `graph.started`; nothing is created or claimed. Storage failures reject too: before `graph.started` when the run cannot be created or claimed, and after it when a step write fails or the storage refuses the outcome even as `failed`. `GraphOutcome<typeof graph>` and `GraphEvent<typeof graph>` type the state, interrupts and each node's progress.

Both take one `GraphCallOptions`: `{ runId?, scope?, context?, signal?, maxSteps? }`. `runId` and `scope` need a graph with [storage](#store-runs); without it, the `runId` is a generated UUID.

| Builder | Meaning |
|---|---|
| `last(schema)`, `append(item)`, `reduce(schema, fn, initial)` | a state field: its zod schema and how it merges updates |
| `.node(name, fn, { progressSchema? })` | a step; `fn(state, ctx)` returns the fields it changes |
| `.edge(a, b)`, `.edge(a, [b, c])`, `.edge(a, END)` | a fixed edge, a fan-out, the end of a branch |
| `.edge(a, (s) => …, [b, END])` | a conditional edge, with every possible target |
| `.edge([a, b], c)` | a fan-in: `c` waits for both |
| `.start(a)` or `.start([a, b])` | the first step |
| `new Graph({ id, state })` | the field schemas compose the run-input schema; `describe()` returns its input side as JSON Schema |
| `new Graph({ id, state, contextSchema })` | each run's `context` option is parsed by this zod schema; `describe().contextJsonSchema` is its input side |

`ctx` gives a node five things:

| Member | Use |
|---|---|
| `signal` | an AbortSignal for cancellation; an Agent called with it is recorded: `node.agent` events, and `agents(graphId, runId)` of the stored run |
| `step` | the step index |
| `context` | the run's context parsed by `contextSchema`, `null` without one |
| `progress(value)` | live `node.progress` stream events, parsed by the node's `progressSchema` (any JSON without one) |
| `suspend(interruption, payload?)` | pause the graph; the payload is parsed by the interruption's `payloadSchema`, and there is none without one |

## Suspend and resume

```ts
import { z } from "zod";
import { defineNodeInterruption } from "@beavory/graph";

const approval = defineNodeInterruption({
  id: "approve", version: 1,
  payloadSchema: z.object({ amount: z.number() }),
  responseSchema: z.boolean(),
  resolve: (ok) => ({ approved: ok }),
});
graph.node("approve", (s, ctx) => ctx.suspend(approval, { amount: s.amount })).interruption(approval);

const paused = await graph.run(input);
if (paused.status === "suspended" && paused.checkpoint)
  await graph.run({ resume: { checkpoint: paused.checkpoint, answers: [{ interrupt: paused.interrupts[0]!, value: true }] } });
```

- **Resuming.** The suspended node is not run again: the answer is parsed with the zod `responseSchema`, then `resolve` turns it into its update. `GraphInterruptOf<typeof graph>` narrows an interrupt's `payload` by `definitionId`, and `GraphAnswer<typeof graph>` types each answer's `value`.
- **Rejected answers.** An answer to no pending interrupt is `InterruptNotFound`, a missing or duplicate answer `InvalidConfiguration`, and an answer that fails its schema `InvalidData` (`details.target` `"response"`). A checkpoint of another graph or version, one that names a node the graph no longer has, one that needs an interruption no longer registered, or one whose context no longer fits the graph (a context but no `contextSchema`, or no context for a graph that now has one and no new `context` passed), is `ResumeIncompatible`.
- **Context.** Pass `{ context }` to `run` or `stream`, for a run or a resume. On a new run it is required by the type when the `contextSchema` input has a required key, as on an Agent; a resume may leave it out. It is parsed when the call starts: a mismatch is `InvalidData` (`details.target` `"context"`), and a context for a graph without `contextSchema` is `InvalidConfiguration`. The checkpoint and the stored run keep it. A resume without `context` uses the checkpoint's; a resume with one runs with the new context, which replaces the stored run's.
- **Checkpoints.** A checkpoint is JSON that holds the whole state. Store it on the server, and never accept one from a client.

## Store runs

Give the graph a `storage` to keep its runs:

```ts
import { PostgresqlStorage } from "@beavory/postgresql";

const graph = new Graph({ id: "report", state, storage: new PostgresqlStorage({ pool }) });
```

`LibsqlStorage`, `PostgresqlStorage` and `MongoDBStorage` use a connection of your own, and `MemoryStorage` from `@beavory/core` keeps runs until the process stops. A graph registered on `new Beavory({ storage, graphs: [graph] })` uses that storage and needs none of its own. See [Storage](../../examples/guide/docs/storage.md#choose-storage).

Start a run with `graph.run(input, { runId?, scope? })`, and resume it by id with `graph.run({ resume: { runId, answers } }, { scope? })`. The stored run keeps the input as the state schema's output and the parsed `context` (`null` without one), and a resume stores the context it ran with. A checkpoint resume (`{ resume: { checkpoint, answers } }`) needs a graph without storage. No state field can be named `resume` or `recover`.

| Behavior | Detail |
|---|---|
| First event | `graph.started` (with `runId` and the stored run's `createdAt` as `startedAt`) |
| Saving | after every step |
| A failure | stored as `failed`, and the outcome is `failed`. The error keeps its `cause` |
| A caller abort | stored as `cancelled` with its `reason`, and the outcome is `cancelled` |
| The step limit | stored as `stopped` with reason `GraphStepLimit` (`GRAPH_STOP_REASON.STEP_LIMIT`), and the outcome is `stopped` |
| A consumer that leaves `stream` early | only stops reading, as with an Agent stream: the run goes on to its end and is stored with its outcome; the `signal` or an abort cancels it |
| An outcome the database refuses | stored and reported as `failed` with the database's error when it accepts that; otherwise the error rejects |
| A second concurrent resume | rejected with `GraphRunConflict` |
| A crashed run | stays `running`; its writer renews a 5-minute lease (`leaseExpiresAt`) while it runs. Once that expires, `graph.run({ recover: { runId } })` continues it after its last stored step, and the old writer stops at its next write with `GraphRunConflict` |
| A failed run | `graph.run({ recover: { runId } })` retries it from the state before the failed step, as an Agent recover retries a failed execution |
| A rejected start | an invalid graph, `maxSteps`, input, context or answer is rejected before a run is created or claimed |
| A resume or recover whose next step is outside `maxSteps` | ends `stopped` with reason `GraphStepLimit`, as an Agent resume past its `maxTurns` |

## Implement a storage

A `GraphStorage` has one method, `graph()`, which returns a `GraphStore`; return the same one to every caller. A `GraphStore` keeps one record per run, one per completed step and one per Agent that a node ran. `claim`, `renew`, `step` and `finish` compare-and-set on the run's `version` and status. Build each new run with `prepareGraphRun` and each change with `claimGraphRun`, `renewGraphRun`, `stepGraphRun` or `finishGraphRun`, then write the result atomically (they reject unstorable data with `InvalidData` before you write); page with `graphPage`, reading the cursor position with `graphRunsAfter`/`graphStepsAfter`/`graphAgentsAfter` and the `graphRunsBinding`/`graphStepsBinding`/`graphAgentsBinding` bindings. Verify an implementation with the shared suite:

```ts
import { graphStoreConformance } from "@beavory/graph/testing";

graphStoreConformance("my storage", () => new MyStorage().graph());
```

`close()` must be idempotent, and every later call must reject `Disposed`; the suite checks both. The suite needs `vitest` (an optional peer dependency).

## Errors

Errors are `BeavoryGraphError` with a `code` from `GRAPH_ERROR_CODE`:

- `GraphInvalid`
- `GraphUnknownNode`
- `GraphStateConflict`
- `GraphJoinIncomplete`
- `GraphNodeFailed`
- `GraphRunNotFound`
- `GraphRunConflict`

Invalid run input, run context, node updates, progress values and suspend payloads are core `InvalidData` errors with `details.target` `"input"`, `"context"`, `"update"`, `"progress"` or `"payload"` (and `details.node` for the last three), raised before any node runs for input and context. A store write of data that is not JSON or holds U+0000 or a lone surrogate is `InvalidData` with `details.target` `"input"`, `"context"`, `"state"`, `"update"` (with `details.node`) or `"payload"` (with `details.interruptId`).

Failures during a run are the outcome's `error`, with the `step` they happened in in `details`; the outcome's `state` is the state before that step.
