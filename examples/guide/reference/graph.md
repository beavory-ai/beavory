---
title: Graph
description: Every export of @beavory/graph and @beavory/graph/testing, including Graph, schema reducers, run and stream with their outcome, call options, run context, node context, interruptions, events, stores and error codes.
---

# Graph

`@beavory/graph` runs a workflow as a graph of nodes over state built from zod schemas. A [`Graph`](#graph-class) holds the state reducers, nodes and edges; [`run()`](#run) and [`stream()`](#stream) execute it in steps and end with one [outcome](#graphoutcome), and a node can suspend the run until a person answers. Pass a [`GraphStore`](#graphstore) as the `store` option to keep each run. `@beavory/graph/testing` holds the store conformance suite. The [graphs guide](../docs/graph/index.md) walks through a full example.

## Usage example

```ts
import { append, defineNodeInterruption, END, Graph, last, MemoryGraphStore, reduce } from "@beavory/graph";
import { z } from "zod";

const review = defineNodeInterruption({
  id: "order:review",
  version: 1,
  payloadSchema: z.object({ amount: z.number() }),
  responseSchema: z.object({ ok: z.boolean() }),
  resolve: (answer) => ({ approved: answer.ok }),
});

const order = new Graph({
  id: "order",
  state: {
    amount: last(z.number().positive()),
    log: append(z.string()),
    total: reduce(z.number(), (a, b) => a + b, 0),
    approved: last(z.boolean().optional()),
  },
  contextSchema: z.object({ tenantId: z.string() }),
})
  .node("price", (s) => ({ total: s.amount, log: "priced" }))
  .node("review", (s, ctx) => ctx.suspend(review, { amount: s.total }))
  .node("ship", (_s, ctx) => ({ log: `shipped for ${ctx.context.tenantId}` }))
  .interruption(review)
  .start("price")
  .edge("price", (s) => (s.total > 100 ? "review" : "ship"), ["review", "ship"])
  .edge("review", (s) => (s.approved ? "ship" : END), ["ship", END])
  .edge("ship", END);

const store = new MemoryGraphStore();
const context = { tenantId: "acme" };

const paused = await order.run({ amount: 250 }, { store, context });
if (paused.status === "suspended") {
  const answers = [{ interrupt: paused.interrupts[0]!, value: { ok: true } }];
  const done = await order.run({ resume: { runId: paused.runId, answers } }, { store });
  console.log(done.status, done.state.log); // "completed" [ "priced", "shipped for acme" ]
}
```

## Entry points

| Entry | Contents |
| --- | --- |
| `@beavory/graph` | Everything on this page except `graphStoreConformance`. Peer dependencies: `@beavory/core`, `zod`. |
| `@beavory/graph/testing` | [`graphStoreConformance`](#graphstoreconformance). Needs `vitest`, an optional peer dependency. |

## Graph class

```ts
new Graph(options: GraphOptions)
```

| Name | Type | Default | Description |
| --- | --- | --- | --- |
| `id` (required) | `string` | | Non-empty graph ID. Checkpoints and stored runs carry it. Throws `InvalidConfiguration` if empty. Its literal type is kept, so `Beavory.getGraph()` looks the graph up by it. |
| `state` (required) | `StateShape` | | One [reducer](#reducers) per state field. Their schemas compose the run-input schema. A field named `resume` throws `GraphInvalid`, because `{ resume }` as run input continues a run. |
| `contextSchema` | `z.ZodType` | none | Parses each call's `context` option; nodes read the output as `ctx.context`, and checkpoints and stored runs keep it. Its output must be a JSON object. See [Run context](#run-context). |

The field schemas and `contextSchema` must be representable as JSON Schema, or the constructor throws `InvalidConfiguration`; a non-zod `contextSchema` throws it too.

You never write the class's type arguments. They are inferred and grow as you build: node names from `.node()`, so edges and `start()` accept only names already added; interruptions from `.interruption()`, which type answers and interrupt payloads; each node's `progressSchema`; and the `contextSchema`. Read them back with the [type aliases](#types-from-a-graph).

### Properties

| Name | Type | Description |
| --- | --- | --- |
| `id` | `string` | The graph ID. |
| `"~types"` | `{ input; state; context; interrupt; answer }` | Type-only, absent at runtime: the run input, state, context input, interrupt view and answer (`{ interrupt, value }` with the responseSchema's input). `@beavory/server` reads it to type the graph over HTTP. |

## Methods

### node()

```ts
node(name: string, fn: NodeFn, options?: NodeOptions): Graph
```

Adds a node and returns the graph with `name` added to its node names. `options.progressSchema` is a zod schema that parses each `ctx.progress()` value of this node; `node.progress` events carry its output. Throws `InvalidConfiguration` for an empty name or a non-zod `progressSchema`, and `GraphInvalid` for `START`, `END` or a name already added. See [node functions](#node-functions).

### edge()

```ts
edge(from: N, to: N | End | readonly N[]): this
edge(from: readonly N[], to: N): this
edge(from: N, route: (state: Readonly<State>) => T | readonly T[], targets: readonly T[]): this
```

`N` is a node name already added, and `T` is one of `targets`.

- **Fixed edge.** `edge(a, b)` runs `b` after `a`. `edge(a, [b, c])` fans out; `edge(a, END)` ends that branch.
- **Fan-in.** `edge([a, b], c)` runs `c` once every source has finished, however many steps each branch takes. Throws `GraphInvalid` with fewer than two sources.
- **Conditional edge.** `route` runs after `from`'s step, on the merged state, and returns one target or an array of targets. `targets` lists every target it may return; `toMermaid()` draws each as a dashed arrow. Throws `GraphInvalid` without targets.

Throws `GraphInvalid` if `from`, or a fan-in source, is not a node yet. Targets are checked when a run starts. While a run executes, a route that returns a target outside `targets` fails it with `GraphUnknownNode`, and a route that throws fails it with `GraphNodeFailed`, `details.phase: "route"` and the thrown error as `cause`. Routes are called synchronously; return a value, not a Promise. A route that returns a Promise fails the run with a plain `TypeError`, not a `BeavoryGraphError`.

### start()

```ts
start(to: N | readonly N[]): this
```

Sets the nodes of the first step. An array runs them in parallel. Calling it again replaces the start.

### interruption()

```ts
interruption(definition: NodeInterruption): Graph
```

Registers an [interruption](#definenodeinterruption) that nodes may suspend with and that a resume can answer, and adds it to the graph's type. Its `resolve` must return an update of this graph's state. Throws `GraphInvalid` if the same `id` and `version` is already registered.

### describe()

```ts
describe(): GraphDescription
```

What a client needs to show, start and answer the graph:

| Field | Type | Description |
| --- | --- | --- |
| `id` | `string` | Graph ID. |
| `nodes` | `string[]` | Node names in the order they were added. Updates of one step merge in this order. |
| `mermaid` | `string` | The output of `toMermaid()`. |
| `inputJsonSchema` | `JsonObject` | The composed state schema's input side as JSON Schema: the run input. |
| `contextJsonSchema` | `JsonObject \| null` | `contextSchema`'s input side as JSON Schema, or `null` without one. |
| `interruptions` | `{ id, version, payloadJsonSchema, responseJsonSchema }[]` | Each registered interruption; `payloadJsonSchema` is `null` without a `payloadSchema`. |

### run()

```ts
run(input: GraphInput | { resume: GraphResumeTarget }, options?: GraphCallOptions): Promise<GraphOutcome>
```

Starts a run, or continues a suspended one with `{ resume }` or a failed or crashed one with `{ recover }`, and resolves with its [outcome](#graphoutcome) once it completes, suspends, stops, fails or is cancelled. On a new run, `options` with its `context` is required by the type when the graph's `contextSchema` input has a required key, as on an Agent; a resume may leave both out. `stream()` takes the same arguments. It reads [`stream()`](#stream) to the end, so it checks and rejects exactly as `stream()` does.

- **Resolves** for every run that started, including a node failure, an invalid update, the step limit and an abort after the start: `status` is `"failed"` with `error`, `"stopped"` with reason `"GraphStepLimit"`, or `"cancelled"` with its reason, as an Agent outcome.
- **Rejects** only when nothing ran or the run could not be stored: see [What rejects](#what-rejects).

### stream()

```ts
stream(input: GraphInput | { resume: GraphResumeTarget }, options?: GraphCallOptions): AsyncGenerator<GraphEvent, void>
```

Runs the graph and yields its [events](#events): `graph.started` first, then the events of each step, then one `graph.suspended` or `graph.end` whose `outcome` is what `run()` resolves with.

- **Thrown when called.** The wiring (a start, edges to known nodes, an outgoing edge for every node), the options, the `signal`, the input and the context are checked before `stream()` returns, and so are a checkpoint resume's checkpoint and answers. Nothing runs.
- **Thrown while iterating.** A resume by `runId` reads the stored run when iteration starts, then checks it and its answers before it claims the run. A store failure is thrown, before `graph.started` when the store cannot create or claim the run, and after it when a step write fails or the store refuses the outcome even as `failed`.
- **Stopping early.** Breaking out of the loop, or calling `return()`, only stops reading, as with an Agent stream: the run goes on to its end and a store keeps its outcome. Abort the `signal` to cancel it. A stream you leave before its first event never starts the run.

Each input field is set to its schema's output; the other fields start from their reducer's initial value.

### toMermaid()

```ts
toMermaid(): string
```

Mermaid flowchart text with `start` and `end` nodes. Fixed edges are solid arrows, conditional targets are dashed arrows, and a fan-in is drawn through a small junction node. Names that are not safe Mermaid IDs, and the name `end`, get generated IDs and keep their name as the label.

## Run input and resume

The first argument of `run()` and `stream()` is the run input, `{ resume }` or `{ recover }`:

| Argument | Meaning |
| --- | --- |
| `GraphInput` | A new run. Parsed by the composed state schema: strict, so a field the state does not have is rejected. Rejected input is `InvalidData` with `details.target` `"input"`. |
| `{ resume: { runId, answers } }` | Continues a stored suspended run. Needs the `store` option. |
| `{ resume: { checkpoint, answers } }` | Continues a run from the checkpoint of its suspended outcome. Not stored: a `store` option rejects with `InvalidConfiguration`. |
| `{ recover: { runId } }` | Retries a stored `failed` run, or continues a `running` run whose writer stopped; see [Recover a failed or crashed run](#recover-a-failed-or-crashed-run). Needs the `store` option. |

```ts
type GraphResumeTarget = ({ runId: string } | { checkpoint: GraphCheckpoint }) & { answers: readonly GraphAnswer[] };
```

A target with both or neither of `runId` and `checkpoint` rejects with `InvalidConfiguration`, and so does the `runId` option on a resume: a resume names its run in `resume.runId`.

### Recover a failed or crashed run

`{ recover: { runId } }` retries a stored run that failed, as an Agent's `{ recover }` retries a failed execution, and continues one whose process died mid-run. A run that died stays `running`: its writer holds a lease (`GraphRun.leaseExpiresAt`) of 5 minutes, renewed by every step and by a heartbeat every 100 seconds, so a node that runs longer keeps it, and a recover can take the run once the lease expires:

```ts
const run = await store.get("order", runId);
const crashed = run?.status === "running" && run.leaseExpiresAt && Date.parse(run.leaseExpiresAt) <= Date.now();
if (run?.status === "failed" || crashed) {
  const outcome = await order.run({ recover: { runId } }, { store });
}
```

| Behavior | Detail |
| --- | --- |
| Where it continues | It replays the stored steps' routes to the step after the last stored one and runs that step again: for a failed run, the step that failed, from the state before it. Nodes of stored steps do not run again. The retried run drops the failure's `reason` and `error`, and its outcome replaces them. The replay calls conditional routes again, so they must be pure, as the engine expects: a route that reads the time or outside state can rebuild a different next step, and one that throws makes every recover fail. The input is the stored one, which the state schema already parsed, so it is not parsed again. |
| A failed or crashed resume | A run that failed or crashed inside a resumed step runs that whole step again: its node suspends again at the same interrupt, so the answer must be given again, and its other nodes run again. The context passed to a crashed resume is not kept; pass it to the recover or to the next resume. |
| Context | The stored context, unless the `context` option gives a new one, as on a resume. |
| What rejects | A `completed`, `stopped`, `cancelled` or `suspended` run, or a `running` one whose lease has not expired, rejects with `GraphRunConflict`, as an Agent recover of an ended execution rejects with `AlreadyTerminal`; a run that does not exist in `scope` with `GraphRunNotFound`. Of two concurrent recovers, one rejects with `GraphRunConflict`. A rejected recover changes nothing. |
| The old writer | A recover claims the run, so the old writer's next renew or step write conflicts. It aborts its nodes' `signal`, writes nothing more and rejects with `GraphRunConflict`. |
| Renewals that keep failing | A renew that fails without a conflict, for example while the database is down, is retried every 5 seconds. A writer that still holds no renewed lease 10 seconds before its lease expires stops itself the same way: it aborts its nodes' `signal`, writes nothing more and rejects with `GraphRunConflict` ("lost its lease"), with the last renew error as `cause`. The run stays `running` until a recover after the lease expires. |
| A write whose answer was lost | A renew, step or finish write that fails without a conflict may still have committed. The writer reads the run back with `get`: if it holds the version that write would have produced and the writer's lease is still more than 10 seconds from expiring, the writer takes it as written and goes on (a recover's claim produces that version too, but only after the lease expired); if it still holds the old version, the write failed as reported; if another writer changed it, this writer stops with `GraphRunConflict`. When the read fails too, a step or finish write fails as reported and a renew is retried as above. |
| Input | `{ recover: { runId } }` with any other key, beside it or inside it, rejects with `InvalidConfiguration`, and so do the `runId` option and a missing `store`. No state field can be named `recover`. |
| A dropped stream | A `stream()` you stop reading without finishing the loop or calling `return()` never ends, so its heartbeat keeps the lease until the process exits. Leave a `for await` loop with `break`, or call `return()`, and the run goes on to its end. |

A recover compares the stored lease, written from the old writer's clock, with its own clock, so the two machines' clocks must agree within 10 seconds (the margin by which a writer that cannot renew stops early), or the two writers can overlap. A process paused for longer than the lease can be recovered while its node still runs: the node is aborted and fenced at its next write, but what it did until then can happen twice. Make such nodes idempotent.

### Answers

```ts
type GraphAnswer = { interrupt: { id: string; definitionId: string }; value: unknown };
```

One answer per pending interrupt. `interrupt` is the interrupt it answers; an interrupt from the outcome can be passed as is. A stored run's interrupts are untyped (`definitionId: string`), so on a graph with registered interruptions name the interruption's `definitionId` yourself, as in `{ interrupt: { id: run.interrupts[0]!.id, definitionId: approval.id }, value }`. On a graph with registered interruptions, `GraphAnswer<typeof graph>` is a union with one member per interruption: `definitionId` selects it, and `value` is that interruption's `responseSchema` input. On an untyped graph, `interrupt` needs only `id` and `value` is any JSON value. At run time an answer is matched by `interrupt.id` alone; `definitionId` is not checked, as in core.

Every check runs before anything runs, and with a store before the run is claimed, so a rejected resume changes nothing:

| Problem | Error |
| --- | --- |
| `answers` is not an array, or an answer has no `interrupt.id` | `InvalidConfiguration` |
| An answer names no pending interrupt | `InterruptNotFound` |
| A pending interrupt has no answer, or two | `InvalidConfiguration` |
| A `value` fails its interruption's `responseSchema` | `InvalidData`, `details.target` `"response"`, `details.interruptId` |
| The checkpoint is of another graph or `CHECKPOINT_VERSION`, names a node the graph no longer has, needs an interruption version that is not registered, or has no pending interrupts | `ResumeIncompatible` |
| The checkpoint has a context but the graph has no `contextSchema`, or the graph has one but the checkpoint has no context and the call passes no `context` | `ResumeIncompatible` |
| A stored run does not exist in `scope` | `GraphRunNotFound` |
| A stored run is not `suspended`, or another resume claimed it first | `GraphRunConflict` |

A step that suspends still checks the updates of the nodes that finished in it, as a merge would: an invalid update or two writes to one `last()` field fail the run instead of suspending it, so no answer is spent on a run that cannot continue. Suspended nodes do not run again: each parsed answer goes through its interruption's `resolve`, whose return is that node's update and is checked like any other update. Updates of nodes that finished in the same step come from the checkpoint. A `resolve` that throws fails the run with `GraphNodeFailed`.

## GraphCallOptions

The second argument of `run()` and `stream()`, for a run and a resume alike:

| Name | Type | Default | Description |
| --- | --- | --- | --- |
| `store` | `GraphStore` | none | Stores the run, its steps and its outcome. A resume by `runId` reads the run from it. See [GraphStore](#graphstore). |
| `runId` | `string` | generated | The new stored run's ID, so a retried call cannot create it twice: the store rejects a duplicate with `GraphRunConflict`. Needs `store`. A resume rejects it with `InvalidConfiguration`. |
| `scope` | `Scope` | `{}` | The stored run's scope, and the scope a resume finds its run in. Needs `store`. |
| `context` | the `contextSchema` input | none | Parsed by the graph's `contextSchema`. Required by the type of a new run's options when the `contextSchema` input has a required key, as on an Agent; optional on a resume, which keeps the checkpoint's. See [Run context](#run-context). |
| `signal` | `AbortSignal` | none | Aborting it after the run started ends it `cancelled`, also after a stream's consumer stopped reading. Once the run stores the questions of a suspension, the signal does nothing, as for an Agent or a Session; cancel a suspended run through the server's [abort route](http-api.md#graphs). When the signal is already aborted, the call rejects with core's `Cancelled` before anything is created or claimed. Running nodes see it through `ctx.signal`. |
| `maxSteps` | `number` | `DEFAULT_MAX_STEPS` (25) | Steps allowed from the beginning of the run, counting steps before a resume. Must be a positive integer, or `GraphInvalid`. A run that would start step `maxSteps` ends `stopped` with reason `GraphStepLimit`, as an Agent stops at a limit. |

`runId` or `scope` without a `store` rejects with `InvalidConfiguration`. Without a store, each run, and each checkpoint resume, gets a generated UUID as its `runId`.

### Run context

| Graph | `context` option | Result |
| --- | --- | --- |
| With `contextSchema` | given | Parsed; a mismatch is `InvalidData` with `details.target` `"context"`. The output must be a JSON object. |
| With `contextSchema` | left out | A type error on a new run when the schema's input has a required key. Otherwise parsed as `undefined`, so it works only if the schema turns that into an object, as `.default({})` does. On a resume, the checkpoint's context is used instead. |
| Without `contextSchema` | given | `InvalidConfiguration`. An Agent without a `contextSchema` accepts any JSON object; a graph does not. |
| Without `contextSchema` | left out | `ctx.context` is `null`. |

The checkpoint and the stored run keep the parsed context (`null` without a `contextSchema`). A resume runs with its new context or the checkpoint's, and stores it as the run's `context`.

## GraphOutcome

What `run()` resolves with, and the `outcome` of the last event of `stream()`:

| Field | Type | Description |
| --- | --- | --- |
| `graphId`, `runId` | `string` | The run's graph and ID. A stored run's ID, or a generated UUID. |
| `status` | `GraphOutcomeStatus` | `"completed"`, `"suspended"`, `"stopped"`, `"failed"` or `"cancelled"`: an Agent outcome's statuses, without `"interrupted"`, which a graph node has no equivalent of. |
| `reason` | `string \| null` | Why the run ended, as an Agent outcome's `reason`: for a cancelled run, a string abort reason, else `"Cancelled"` (core's `DEFAULT_CANCEL_REASON`), an `Error` reason included; `"GraphStepLimit"` for a stopped run; the error's code for a failed run; `null` otherwise. |
| `state` | the graph's state | The last merged state. For a suspended, stopped, failed or cancelled run, the state before the step that paused or did not run or finish. |
| `interrupts` | `readonly GraphInterruptOf<typeof graph>[]` | The pending interrupts of a suspended run; `[]` otherwise. |
| `checkpoint` | `GraphCheckpoint \| null` | Set only for a suspended run; continue it with `{ resume: { checkpoint, answers } }`. In process only: the server never sends it. |
| `error` | `ErrorInfo \| null` | Why a failed run failed; `null` otherwise, a stopped or cancelled run included, as for an Agent. It keeps the thrown error as `details.cause` and the `step` it happened in. |
| `startedAt` | `string` | ISO time. A stored run's `createdAt`. |
| `endedAt` | `string \| null` | ISO time; `null` while suspended. |

`GRAPH_OUTCOME_STATUS` holds the statuses (`COMPLETED`, `SUSPENDED`, `STOPPED`, `FAILED`, `CANCELLED`), typed `GraphOutcomeStatus`. `GRAPH_STOP_REASON.STEP_LIMIT` (`"GraphStepLimit"`) is a stopped run's `reason`: a stop reason, as an Agent's `MaxTurns`, not an error code.

### What rejects

`run()` rejects, and `stream()` throws, only when nothing ran or the run could not be stored:

| Cause | Error |
| --- | --- |
| Invalid wiring, or `maxSteps` that is not a positive integer | `GraphInvalid` |
| Input the state schema rejects | `InvalidData`, `details.target` `"input"` |
| A context the `contextSchema` rejects | `InvalidData`, `details.target` `"context"` |
| Invalid options: `runId` or `scope` without `store`, `context` without `contextSchema`, a malformed resume target, `runId` on a resume, a checkpoint resume with `store`, a resume by `runId` without `store` | `InvalidConfiguration` |
| A rejected resume | See [Answers](#answers) |
| A `signal` already aborted | core's `Cancelled`; nothing is created or claimed |
| The store fails | The store's error. Before `graph.started` when it cannot create or claim the run; after it when a step write fails, or the store refuses the outcome even as `failed` |

## START and END

```ts
const START = "__start__";
const END = "__end__";
type End = typeof END;
```

`END` is an edge or route target that ends a branch. The run completes when no node is left to run. `START` names the start node in `toMermaid()`. Neither can be a node name.

## Reducers

Each state field has a reducer: its zod schema, its run input, its start value and its merge:

| Function | Field type | Run input | Update type | Initial | Merge |
| --- | --- | --- | --- | --- | --- |
| `last(schema)` | schema output | schema input; required unless the schema accepts `undefined` | schema input | the input value, or `undefined` | Replaces the value. Two nodes writing it in one step fail with `GraphStateConflict`. |
| `append(item)` | item output `[]` | an optional array of item inputs | one item input or an array of them | the input array, or `[]` | Adds the items. |
| `reduce(schema, fn, initial)` | schema output | optional, schema input | schema input | the input value, or `initial` parsed by the schema | `fn(current, update)`, both parsed. |

- `reduce()` throws `InvalidConfiguration` when `initial` does not match the schema. Each reducer throws `InvalidConfiguration` for a non-zod schema.
- An update is parsed field by field when its step merges, and a field set to `undefined` is not a write. A rejected update fails the run with `InvalidData`, `details.target` `"update"` and `details.node`.
- A `reduce()` result must be JSON, or the run fails with `InvalidData` (`details.target` `"update"`, `details.node`). A `fn` that throws fails it with `GraphNodeFailed`, `details.phase: "merge"` and the error as `cause`.
- A field named `resume` makes `new Graph()` throw `GraphInvalid`.

| Type | Description |
| --- | --- |
| `Reducer` | `{ kind: "last" \| "append" \| "reduce"; input; update; initial(); merge(current, update) }`: the field's run-input schema, its update schema, its start value and its merge. |
| `StateShape` | `Record<string, Reducer>`, the type of `state`. |
| `StateOf<typeof state>` | The state a node reads: each field's schema output. |
| `UpdateOf<typeof state>` | The update a node returns: every field optional, in its update type. |
| `InputOf<typeof state>` | The run input: the composed schema's input. |

Two helpers run the reducers outside a graph:

```ts
initialState(reducers: StateShape, input: unknown): StateOf<typeof reducers>
mergeStep(reducers: StateShape, state: StateOf<typeof reducers>, updates: readonly (readonly [node: string, update: object])[]): StateOf<typeof reducers>
```

`initialState` parses the input with the composed schema, like a run, and throws `InvalidData` (`details.target` `"input"`). `mergeStep` merges one step's updates in the given order. It parses every update first, so it throws before applying anything: `InvalidData` (`details.target` `"update"`) for a rejected update and `GraphStateConflict` for two writes to one `last()` field.

## Node functions

```ts
type NodeFn = (state: Readonly<State>, ctx: NodeContext) => Update | void | Suspend | Promise<Update | void | Suspend>;
```

A node reads a frozen snapshot of the state and returns the fields it changes, nothing, or `ctx.suspend(...)`. All nodes of a step get the same snapshot. Throwing fails the run with `GraphNodeFailed`, the error as `cause` and `details.node`. The first failure aborts the other nodes of the step.

### NodeContext

| Member | Type | Description |
| --- | --- | --- |
| `signal` | `AbortSignal` | Aborts when the run's `signal` aborts, a sibling node fails or another writer recovered the run. A consumer that stops reading does not abort it. Pass it to Agent calls. |
| `step` | `number` | The step index, from 0. |
| `context` | the `contextSchema` output, or `null` | The run's parsed context; `null` without a `contextSchema`. |
| `progress(value)` | `(value) => void` | Yields a `node.progress` right away with `value` parsed by the node's `progressSchema`, or any JSON value without one. Calls after the node settles are ignored. |
| `suspend(definition, payload?)` | `(definition, ...payload) => Suspend` | Returns the value that suspends the run. `definition` must be registered with `.interruption()`, or the run fails with `GraphInvalid`. The payload is parsed by the definition's `payloadSchema`; without one, `suspend` takes no payload and the interrupt's `payload` is `null`. |

`progress` and `suspend` throw `InvalidData` into the node when the value fails its schema or is not JSON: `details.target` is `"progress"` or `"payload"`, with `details.node`. A node that catches the error keeps running; one that lets it escape fails the run with it.

`Suspend` is the class of the value `suspend` returns, with `definition` and `payload`. A `Suspend` a node builds itself is parsed by the definition's `payloadSchema` too.

## defineNodeInterruption()

```ts
defineNodeInterruption(definition: {
  id: string;
  version: number;
  payloadSchema?: z.ZodType;
  responseSchema: z.ZodType;
  resolve: (response: z.output<typeof responseSchema>, payload: z.output<typeof payloadSchema> | null) => Update;
}): NodeInterruption
```

Defines what a person sees, what they answer and how the answer becomes the node's update.

| Name | Type | Description |
| --- | --- | --- |
| `id` (required) | `string` | Non-empty ID. Typed graph answers and interrupts are narrowed by it. |
| `version` (required) | `number` | Integer of 1 or more. A checkpoint names the `id` and `version` it waits for, so bump `version` when the answer or payload changes shape. |
| `payloadSchema` | `z.ZodType` | Parses the `ctx.suspend()` payload; its output must be JSON. Without it, `suspend` takes no payload and the payload is `null`. |
| `responseSchema` (required) | `z.ZodType` | Parses the answer. |
| `resolve` (required) | `(response, payload) => update` | Turns the parsed answer and the parsed payload into the node's update. Must be synchronous. |

Returns a frozen `NodeInterruption`, which adds `responseJsonSchema` and `payloadJsonSchema`: each schema's input side as JSON Schema (`payloadJsonSchema` is `null` without a `payloadSchema`). Throws `InvalidConfiguration` for an empty ID, an invalid version or a schema JSON Schema cannot represent.

## Events

`GRAPH_EVENT` holds the event names:

| Constant | `type` | Payload | When |
| --- | --- | --- | --- |
| `STARTED` | `graph.started` | `graphId`, `runId`, `startedAt` | First event, once the run is created or claimed; with a store, `startedAt` is the stored run's `createdAt`. |
| `STEP_START` | `step.start` | `step`, `nodes` | A step begins with these nodes. A resumed step has none. |
| `NODE_PROGRESS` | `node.progress` | `step`, `node`, `progress` | A node called `ctx.progress(value)`; `progress` is the `progressSchema` output. |
| `NODE_AGENT` | `node.agent` | `step`, `node`, `agent` | An Agent called with `ctx.signal` moved on. `agent` is an `AgentRunUpdate`: `streamId`, `agentId`, `stored`, `request` (in the first one), `records` (new or changed, each whole) and new `messages`. |
| `NODE_END` | `node.end` | `step`, `node`, `update` | A node finished with this update, in finishing order. On resume, an answered node's update from `resolve`. |
| `STEP_END` | `step.end` | `step`, `state` | The step's updates merged into `state`. |
| `SUSPENDED` | `graph.suspended` | `outcome` | The last event of a run that paused. The paused step has no `step.end`. |
| `END` | `graph.end` | `outcome` | The last event of a run that completed, stopped, failed or was cancelled. |

`GraphEvent<typeof graph>` is the union of these events for that graph: typed `state`, `update` and `outcome`, and `node.progress` narrowed by `node`.

## Types from a graph

Each alias takes `typeof graph`, so no type argument is written by hand:

| Type | Description |
| --- | --- |
| `GraphInput<typeof graph>` | The run input: each field's schema input. |
| `GraphState<typeof graph>` | The state nodes read: each field's schema output. |
| `GraphOutcome<typeof graph>` | The [outcome](#graphoutcome) with typed `state` and `interrupts`. Without a type argument, any graph's outcome: `state` is `Readonly<Record<string, unknown>>`, because an unset field is `undefined`. |
| `GraphEvent<typeof graph>` | A `stream()` event. Without a type argument, any graph's event, with `state` and `update` typed like the untyped outcome's `state`. |
| `GraphInterruptOf<typeof graph>` | One `GraphInterruptView` per registered interruption, narrowed by `definitionId`; `GraphInterrupt` on an untyped graph. |
| `GraphInterruptView<Id, Payload>` | A `GraphInterrupt` whose `definitionId` and `payload` are typed. |
| `GraphAnswer<typeof graph>` | One [answer](#answers) to that graph's interrupts. |
| `GraphDescription` | The return of [`describe()`](#describe). |

### GraphInterrupt

| Field | Type | Description |
| --- | --- | --- |
| `id` | `string` | `"<step>:<node>"`. |
| `node` | `string` | The suspended node. |
| `definitionId`, `definitionVersion` | `string`, `number` | The interruption it waits for. |
| `payload` | `JsonValue` | The `payloadSchema` output; `null` without a `payloadSchema`. |
| `responseJsonSchema` | `JsonObject` | The JSON Schema the answer must match: the `responseSchema` input side. |

### GraphCheckpoint

| Field | Type | Description |
| --- | --- | --- |
| `version` | `number` | `CHECKPOINT_VERSION`. |
| `graphId` | `string` | |
| `step` | `number` | The paused step. |
| `state` | `JsonObject` | The state before the paused step. |
| `context` | `JsonObject \| null` | The run's parsed context; `null` without a `contextSchema`. |
| `joins` | `string[][]` | The sources each fan-in has received. |
| `pending` | `{ nodes, updates, suspended }` | The paused step's nodes, the updates of those that finished, and the `GraphInterrupt`s of those that suspended. |

A checkpoint is plain JSON that holds the whole state and context. Keep it in the process or in a store, and never accept one from a client: the server strips it from every response.

`StepEntry` is a step as `GraphStore.step` receives it: `index`, `nodes`, `updates` (by node, as each node returned it), `state` after the step and `agents`, the Agents its nodes ran, if any.

### Constants

| Name | Value | Description |
| --- | --- | --- |
| `DEFAULT_MAX_STEPS` | `25` | Default `maxSteps`. |
| `CHECKPOINT_VERSION` | `2` | The checkpoint format version. A resume rejects other versions with `ResumeIncompatible`. |

## GraphStore

Persistence for graph runs, used through the `store` [call option](#graphcalloptions). A store keeps one record per run and one per finished step. `claim`, `step` and `finish` compare and set on the run's `version` and status; `version` starts at a random value and goes up by one on each change.

```ts
interface GraphStore {
  create(run: CreateGraphRun): Promise<GraphRun>;
  claim(graphId: string, runId: string, version: number, query?: StateQuery): Promise<GraphRun>;
  renew(graphId: string, runId: string, version: number): Promise<GraphRun>;
  step(graphId: string, runId: string, version: number, step: StepEntry<JsonObject>): Promise<GraphRun>;
  finish(graphId: string, runId: string, version: number, outcome: GraphRunOutcome): Promise<GraphRun>;
  get(graphId: string, runId: string, query?: StateQuery): Promise<GraphRun | null>;
  list(query: GraphRunsQuery): Promise<Page<GraphRun>>;
  steps(graphId: string, runId: string, query?: StateQuery & PageOptions): Promise<Page<GraphStepRecord>>;
  agents(graphId: string, runId: string, query?: StateQuery & PageOptions): Promise<Page<GraphAgentRecord>>;
  delete(graphId: string, runId: string, query?: StateQuery): Promise<boolean>;
  close(): Promise<void>;
}
```

| Method | Behavior |
| --- | --- |
| `create` | Stores a new `running` run. `CreateGraphRun` is `{ graphId, runId?, scope?, input, context? }`. Throws `GraphRunConflict` if the graph already has `runId`. |
| `claim` | Moves a `suspended` or `failed` run at `version`, or a `running` run whose lease expired, to `running` with a new lease; a `failed` run drops its `reason` and `error`. |
| `renew` | Extends the lease of a `running` run at `version` and bumps its version. Like `step` and `finish`, it takes no `scope`: only the run's writer calls it. |
| `step` | Stores a step of a `running` run at `version` and sets the run's `state`. Throws `GraphRunConflict` if that step index is stored. |
| `finish` | Stores the outcome of a `running` run at `version`. An outcome with `context` replaces the run's `context`. |
| `get` | The run, or `null` if it does not exist or does not match `scope`. |
| `list` | The graph's runs, newest created first (descending `createdAt`, then `runId`), filtered by `status` and `scope`. `GraphRunsQuery` is `{ graphId, status?, scope?, limit?, cursor? }`. |
| `steps` | A run's steps in index order; an empty page if the run does not match `scope`. |
| `agents` | A run's [Agents](#graphagentrecord) by step, start and id; an empty page if the run does not match `scope`. `step` and `finish` store them with the step or outcome that carries them (`agents`), in the same transaction. |
| `delete` | Deletes a run and its steps. Returns `false` if it does not exist in `scope`. |
| `close` | Releases the store and is idempotent; later calls reject `Disposed`. Database stores leave your connection open. |

`claim`, `renew`, `step` and `finish` throw `GraphRunNotFound` for an unknown run and `GraphRunConflict` when the version or status does not match. Pages hold up to `limit` items (default 50, 1 to 200, else `InvalidConfiguration`) and a `nextCursor`; a cursor from another query throws `InvalidCursor`. A scope matches when the run has every key of the query scope with the same value. `create`, `step` and `finish` throw `InvalidData` for data that is not JSON or holds U+0000 or a lone surrogate, and change nothing. `details.target` names the field (`input`, `context`, `state`, `update` with `details.node`, or `payload` with `details.interruptId`) and `details.issues` holds a fixed issue; see [Errors](errors.md).

How a stored run behaves:

| Behavior | Detail |
| --- | --- |
| Saving | After every step, and the outcome at the end. |
| A failure | Stored as `failed` with its `error`, and its code as `reason`; the outcome is `failed`. The error keeps its `cause`. A recover retries it. |
| The step limit | Stored as `stopped` with reason `GraphStepLimit`; the outcome is `stopped`. |
| A caller abort | Stored as `cancelled` with its reason; the outcome is `cancelled`. A write that fails is tried once more. |
| A consumer that leaves `stream()` early | Nothing changes: the run goes on to its end and is stored with its outcome. |
| An outcome the store refuses | Stored and reported as `failed` with the store's error when the store accepts that; otherwise the store's error rejects. |
| A step write that fails | The run is stored as `failed` if the store still accepts that, then the store's error rejects. |
| A rejected start or resume | Nothing is created or claimed. |

### GraphRun

| Field | Type | Description |
| --- | --- | --- |
| `graphId`, `runId` | `string` | |
| `scope` | `Scope` | |
| `status` | `GraphRunStatus` | See below. |
| `version` | `number` | Compare-and-set version. |
| `input` | `JsonValue` | The run input as the state schema's output. |
| `context` | `JsonObject \| null` | The parsed context the run last ran with; `null` without a `contextSchema`. |
| `state` | `JsonObject \| null` | State after the last stored step or outcome; `null` before the first step. |
| `interrupts` | `GraphInterrupt[]` | Pending interrupts while `suspended`, otherwise `[]`. |
| `checkpoint` | `GraphCheckpoint \| null` | Set while `suspended`. |
| `reason` | `string \| null` | The outcome's `reason` once the run ended `stopped`, `failed` or `cancelled`; `null` otherwise. |
| `error` | `ErrorInfo \| null` | Set when `failed`. |
| `createdAt`, `updatedAt` | `string` | ISO times. |
| `leaseExpiresAt` | `string \| null` | While `running`: until when its writer holds the run, 5 minutes after its last write. `null` otherwise. |

`GRAPH_RUN_STATUS` holds the statuses, typed `GraphRunStatus`:

| Constant | Value | Meaning |
| --- | --- | --- |
| `RUNNING` | `running` | Created, claimed or between steps; a recover may claim it once its lease expires. |
| `SUSPENDED` | `suspended` | Waiting for answers. |
| `COMPLETED` | `completed` | Finished. |
| `STOPPED` | `stopped` | Reached `maxSteps`. |
| `FAILED` | `failed` | Failed with `error`; a recover may retry it. |
| `CANCELLED` | `cancelled` | Aborted. |

### GraphAgentRecord

One Agent that a node called with `ctx.signal`:

| Field | Type | Description |
| --- | --- | --- |
| `graphId`, `runId`, `step`, `node` | `string`, `string`, `number`, `string` | Where it ran. |
| `id`, `agentId` | `string` | Its stream id and the Agent's id. |
| `stored` | `boolean` | `true` for an Agent with a Controller: its own storage has the rest, under `stream.threadId` and `id`. |
| `request` | `AgentRunRequest \| null` | What each model call was given beside the messages: `instructions`, `tools`, `modelOptions` and `output`. |
| `stream` | `StreamRecord` | Its status, times and usage. |
| `turns`, `modelAttempts`, `toolExecutions` | `TurnRecord[]`, `ModelAttemptRecord[]`, `ToolExecutionRecord[]` | Its turns, model calls and tool calls. |
| `messages` | `MessageData[] \| null` | Its messages. |

A run of over 4,000,000 characters of JSON is kept without its request, messages, output and tool data: `request` and `messages` are `null`. `AgentRunEntry` is the record without `graphId` and `runId`, as `GraphStore.step` and `finish` receive it.

`GraphStepRecord` has `graphId`, `runId`, `index`, `nodes`, `updates`, `state` and `createdAt`. `GraphRunOutcome` is `{ status: "suspended", state, interrupts, checkpoint }`, `{ status: "completed", state }`, `{ status: "failed", error }` or `{ status: "cancelled" | "stopped", reason }`, each with an optional `agents`, the Agents of a step that did not finish, and an optional `context`: when set, it replaces the run's stored context. A resume sets it to the context it ran with. A failed run's stored `reason` is its error's code.

### MemoryGraphStore

```ts
new MemoryGraphStore()
```

A `GraphStore` in process memory, for tests and development. Runs are lost when the process exits.

### Database stores

| Factory | Entry | Options |
| --- | --- | --- |
| `createLibsqlGraphStore(options)` | `@beavory/libsql/graph` | `database` (required): a `libsql` `Database`; `namespace`: table name prefix. |
| `createPostgresqlGraphStore(options)` | `@beavory/postgresql/graph` | `pool` (required): a `pg` `Pool`; `schema`: PostgreSQL schema, default `beavory`. |
| `createMongoDBGraphStore(options)` | `@beavory/mongodb/graph` | `database` (required): a MongoDB `Db`; `namespace`: collection name prefix. Needs a replica set or sharded deployment. |

Each returns `Promise<GraphStore>` and creates its tables or collections the first time it opens: `graph_runs`, `graph_steps` and `graph_agents`. The options are the package's storage options. Set `namespace` or `schema` when something of your own already has one of these names; otherwise opening fails with `InvalidConfiguration`. `@beavory/graph` is an optional peer dependency of each package.

### Store-author helpers

To write your own `GraphStore`, read the current run, call one of these and write the result atomically. Each check throws before anything changes.

Every write bumps `version`, and `claim`, `renew`, `step` and `finish` must write only if the stored version is still the one the helper checked: a lock, a transaction or a conditional update on `version`. This is what keeps a recover and the old writer's renew from both winning. The lease travels inside the run, so a store that keeps the run as one document or JSON value needs no new column; a store with a column per field adds one for `leaseExpiresAt`. Leases are stamped with the writing process's clock, so processes that share a store must agree on the time to within 10 seconds. The engine retries a renew that fails without a conflict every 5 seconds and stops the writer before its lease expires; a conflict stops it at once.

| Function | Description |
| --- | --- |
| `prepareGraphRun(run: CreateGraphRun): GraphRun` | Builds a new `running` run with a generated `runId` if none is given, `context` (or `null`), a lease and a random starting version. |
| `claimGraphRun(run, version): GraphRun` | The claimed run, with a new lease. Throws `GraphRunConflict` unless it is at `version` and `suspended` or `failed`, or `running` with an expired or missing lease. A `failed` run's `reason` and `error` are cleared. |
| `renewGraphRun(run, version): GraphRun` | The run with a new lease and the next version. Throws `GraphRunConflict` unless it is `running` at `version`. |
| `stepGraphRun(run, version, step): { run, step, agents }` | The changed run, the `GraphStepRecord` and the `GraphAgentRecord`s to store; an Agent with a stored id replaces it. Throws `GraphRunConflict` unless it is `running` at `version`. |
| `finishGraphRun(run, version, outcome): { run, agents }` | The finished run, with the outcome's `context` when it has one, its `reason` (a failed run's error code) and, when failed, its `error`, and the `GraphAgentRecord`s to store. Throws `GraphRunConflict` unless it is `running` at `version`. |
| `graphRunNotFound(runId): never` | Throws `GraphRunNotFound`. |
| `graphRunAlreadyExists(runId): never` | Throws `GraphRunConflict` for a duplicate `runId`. |
| `graphStepAlreadyExists(runId, index): never` | Throws `GraphRunConflict` for a step index already stored. |
| `graphRunsBinding(query): string` | The binding of a run listing; a cursor only continues the query that made it. |
| `graphStepsBinding(graphId, runId, scope?): string` | The binding of a step listing. |
| `graphAgentsBinding(graphId, runId, scope?): string` | The binding of an Agent listing. |
| `graphRunsAfter(options, binding): [createdAt, runId] \| null` | Where a run listing continues. Throws `InvalidCursor` for a cursor of another query or a rewritten position. |
| `graphStepsAfter(options, binding): number \| null` | Where a step listing continues: after this step index. Throws `InvalidCursor` like `graphRunsAfter`. |
| `graphAgentsAfter(options, binding)` | Where an Agent listing continues: after this `[step, startedAt, id]`, or `null`. |
| `graphPage(rows, limit, binding, key): Page<T>` | Builds a page from up to `limit + 1` ordered rows; the extra row only signals a next page. |

## graphStoreConformance()

```ts
import { graphStoreConformance } from "@beavory/graph/testing";

graphStoreConformance(name: string, factory: () => Promise<GraphStore>): void
```

Registers a Vitest `describe(name)` block with the behavior every `GraphStore` must pass: creating runs with their context, duplicate IDs, `InvalidData` for unstorable or non-JSON data with nothing changed, runs of different graphs that share a `runId` kept apart, steps, compare-and-set conflicts, a single winning claim, leases (granted by `create`, `claim`, `step` and `renew`, cleared by `finish`), the claim of a `failed` run and of a `running` run whose lease expired, while an ended run cannot be claimed, a claim and a renew that never both win, the old writer's conflicts after such a claim, outcomes with their `reason` and `error`, `stopped` included, and the context they replace, scope filters, paging and cursors for runs and steps (scope, limit and cursor checks), deletion, immutable results, and an idempotent `close` after which every call rejects `Disposed`. Each test calls `factory` for a fresh store and closes it afterwards.

```ts
import { MemoryGraphStore } from "@beavory/graph";
import { graphStoreConformance } from "@beavory/graph/testing";

graphStoreConformance("memory store", async () => new MemoryGraphStore());
```

## Over HTTP

[`@beavory/server`](server.md#graph-registration-types) runs a registered graph through `stream()` with its registered `store`. [`POST /api/graphs/:graphId/run` and `/stream`](http-api.md#graphs) take what `run()` and `stream()` take:

- The body is `{ input, options }`, `{ resume: { runId, answers }, options }` or `{ recover: { runId }, options }`; `options` holds `runId` (a new run only), `maxSteps`, `scope` and `context`. Each answer is `{ interrupt: { id }, value }`.
- `run` answers the `GraphOutcome` without its `checkpoint`, with HTTP 200 for every status, `stopped` and `cancelled` included: an abort through `/runs/:runId/abort` or `beavory.shutdown()` during the call. Errors before the run starts keep their status (400, 404, 409).
- `stream` sends the `beavory-run-id` header, then the events of `stream()`; no event or answer contains a checkpoint, and an outcome's `error` is a safe error, without its message.
- An `input` with a `resume` key is refused with 400: over HTTP a resume is the body's `resume`.

## CLI

`beavory graph` in `@beavory/cli` runs the graphs registered on the default `Beavory` export of `src/index.ts`. It loads `.env`, then runs them in its own process, so Agent nodes make real model requests. Each run, resume and recover calls the graph's `stream()` with its registered store, without a `context`.

| Command | Description |
| --- | --- |
| `beavory graph list` | Prints each registered graph ID and its node names. |
| `beavory graph run <graphId> (--input <json> \| --input-file <path>)` | Runs the graph. Pass exactly one of `--input` and `--input-file`. |
| `beavory graph resume <graphId> <runId> --answer <json> [--interrupt <id>]` | Resumes a suspended run. |
| `beavory graph recover <graphId> <runId>` | Retries a `failed` run, or continues a crashed `running` run once its lease expired, and prints like `run`; see [Recover a failed or crashed run](#recover-a-failed-or-crashed-run). |
| `beavory graph runs <graphId> [--status <status>] [--limit <1-200>] [--cursor <cursor>]` | Prints one page of runs, newest created first, as `runId status createdAt`, then `Next cursor: <cursor>` when more remain; pass it as `--cursor` with the same graph and `--status`. `--status` is one of the [run statuses](#graphrun). |
| `beavory graph draw <graphId> [-o <file>]` | Prints the `toMermaid()` text, or writes it to `<file>`. |

- **Output.** `run`, `resume` and `recover` print the `runId`, each step with its nodes, each `ctx.progress()` value and each node as it finishes. A completed run prints its final state. A suspended run prints each interrupt's ID and payload, and the `resume` command to answer it. A failed run prints `failed:` with the error's code and message; a stopped or cancelled run prints `stopped:` or `cancelled:` with its reason.
- **Answers.** `--answer` answers the single pending interrupt, or the one named by `--interrupt`. A resume must answer every pending interrupt, so with several, pass one JSON object keyed by interrupt ID.
- **Stores.** `resume`, `recover` and `runs` run in a new process, so they need a persistent `GraphStore`. With `MemoryGraphStore` they find no runs, and the CLI says so.
- **Exit code.** A stopped, failed or cancelled run, a usage error or any other error exits with 1. Usage errors are reported before the project loads.
- **Cleanup.** After the command, the CLI calls `beavory.shutdown()` and exits, even if a store connection is still open.

## Errors

Graph errors are `BeavoryGraphError`, a `BeavoryError` with a `code` from `GRAPH_ERROR_CODE` (type `GraphErrorCode`). Check them with `BeavoryGraphError.isInstance(error)`. Errors raised while a run executes become the outcome's `error`, with `details.step` and, when a node caused them, `details.node`; the step limit is the stopped outcome's `reason`, not an error.

### Error codes

| Constant | Code | When |
| --- | --- | --- |
| `INVALID` | `GraphInvalid` | The definition is wrong: a reserved or duplicate node name, a state field named `resume` or `recover`, an edge from an unknown node, a fan-in with fewer than two sources, a conditional edge without targets, a duplicate interruption. When a call starts: no start, an edge to an unknown node, a node with no outgoing edge, or `maxSteps` that is not a positive integer. During a run: a node suspends with an unregistered interruption. |
| `UNKNOWN_NODE` | `GraphUnknownNode` | A route returns a target outside its `targets`. |
| `STATE_CONFLICT` | `GraphStateConflict` | Two nodes write the same `last()` field in one step. `details` has `field` and `nodes`. |
| `JOIN_INCOMPLETE` | `GraphJoinIncomplete` | The run ends while a fan-in still waits for some of its sources. |
| `NODE_FAILED` | `GraphNodeFailed` | A node, a route (`details.phase: "route"`), a `reduce()` function (`details.phase: "merge"`) or a `resolve` throws. The original error is `cause`. |
| `RUN_NOT_FOUND` | `GraphRunNotFound` | A resume, a recover or a store method names a run that does not exist in scope. |
| `RUN_CONFLICT` | `GraphRunConflict` | A duplicate `runId` or step, a stale `version`, a run in the wrong status (such as a recover of a completed, stopped or cancelled run), a live lease on recover, a second concurrent resume or recover, or a writer whose run another writer recovered. |

### Core errors

Graph data failures use core's codes, so they read the same as an Agent's:

| Code | When |
| --- | --- |
| `InvalidData` | Data fails its schema or is not JSON. `details.target` is `"input"` (run input), `"context"` (run context), `"update"` (a node's update or a `reduce()` result, with `details.node`), `"progress"` or `"payload"` (with `details.node`) or `"response"` (an answer, with `details.interruptId`). `details.issues` lists paths and expectations, never the values. |
| `InvalidConfiguration` | Empty IDs, a non-zod schema, a schema JSON Schema cannot represent, a `reduce()` initial value its schema rejects, invalid call options, and a missing or duplicate answer. |
| `InterruptNotFound` | An answer names no pending interrupt. |
| `ResumeIncompatible` | A checkpoint the graph can no longer continue. See [Answers](#answers). |
| `Cancelled` | The `signal` was already aborted when the call started. |

## Related

- [Graphs guide](../docs/graph/index.md)
- [HTTP API: graphs](http-api.md#graphs)
- [Server: graph registration types](server.md#graph-registration-types)
- [Storage](../integrations/storage.md)
- [Errors](errors.md)
- [Agent](agent.md)
