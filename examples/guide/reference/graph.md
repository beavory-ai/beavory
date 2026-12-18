---
title: Graph
description: Every export of @tessar/graph and @tessar/graph/testing, including Graph, reducers, node context, interruptions, events, runners, stores and error codes.
---

# Graph

`@tessar/graph` runs a workflow as a graph of nodes over typed state. A [`Graph`](#graph-class) holds the state reducers, nodes and edges; `run()` and `stream()` execute it in steps, and a node can suspend the run until a person answers. [`runGraph`](#rungraph) and [`resumeGraph`](#resumegraph) store each run in a [`GraphStore`](#graphstore). `@tessar/graph/testing` holds the store conformance suite. The [graphs guide](../docs/graph.md) walks through a full example.

## Usage example

```ts
import { append, END, Graph, last, reduce, defineNodeInterruption, GRAPH_ERROR_CODE, TessarGraphError } from "@tessar/graph";
import { z } from "zod";

const review = defineNodeInterruption({
  id: "order:review",
  version: 1,
  responseSchema: z.object({ ok: z.boolean() }),
  resolve: (answer) => ({ approved: answer.ok }),
});

const order = new Graph({
  id: "order",
  state: {
    amount: last<number>(),
    log: append<string>(),
    total: reduce((a: number, b: number) => a + b, 0),
    approved: last<boolean>(),
  },
  inputSchema: z.object({ amount: z.number().positive() }),
})
  .node("price", (s) => ({ total: s.amount!, log: "priced" }))
  .node("review", (s, ctx) => ctx.suspend(review, { amount: s.total }))
  .node("ship", () => ({ log: "shipped" }))
  .interruption(review)
  .start("price")
  .edge("price", (s) => (s.total > 100 ? "review" : "ship"), ["review", "ship"])
  .edge("review", (s) => (s.approved ? "ship" : END), ["ship", END])
  .edge("ship", END);

try {
  const result = await order.run({ amount: 250 });
  if (result.status === "suspended") {
    const done = await order.resume(result.checkpoint, { [result.interrupts[0]!.id]: { ok: true } });
    console.log(done.state.log); // [ "priced", "shipped" ]
  }
} catch (error) {
  if (TessarGraphError.isInstance(error) && error.code === GRAPH_ERROR_CODE.NODE_FAILED) console.error(error.cause);
}
```

## Entry points

| Entry | Contents |
| --- | --- |
| `@tessar/graph` | Everything on this page except `graphStoreConformance`. Peer dependencies: `@tessar/core`, `zod`. |
| `@tessar/graph/testing` | [`graphStoreConformance`](#graphstoreconformance). Needs `vitest`, an optional peer dependency. |

## Graph class

```ts
new Graph<R extends StateShape>(options: GraphOptions<R>)
```

| Name | Type | Default | Description |
| --- | --- | --- | --- |
| `id` (required) | `string` | | Non-empty graph ID. Checkpoints and stored runs carry it. Throws `InvalidConfiguration` if empty. |
| `state` (required) | `StateShape` | | One [reducer](#reducers) per state field. |
| `inputSchema` | `z.ZodType<Partial<StateOf<R>>>` | none | Parses run input before the run starts. Its input side, as JSON Schema, is returned by `describe()`. A schema JSON Schema cannot represent, such as `z.date()`, throws `InvalidConfiguration`. |

The second type parameter `N` collects node names as you call `.node()`, so edges and `start()` accept only names already added.

### Properties

| Name | Type | Description |
| --- | --- | --- |
| `id` | `string` | The graph ID. |

## Methods

### node()

```ts
node<K extends string>(name: K, fn: NodeFn<StateOf<R>, UpdateOf<R>>): Graph<R, N | K>
```

Adds a node and returns the graph with `name` added to its node names. Throws `InvalidConfiguration` for an empty name, and `GraphInvalid` for `START`, `END` or a name already added. See [node functions](#node-functions).

### edge()

```ts
edge(from: N, to: N | End | readonly N[]): this
edge(from: readonly N[], to: N): this
edge<T extends N | End>(
  from: N,
  route: (state: Readonly<StateOf<R>>) => T | readonly T[],
  targets: readonly T[],
): this
```

- **Fixed edge.** `edge(a, b)` runs `b` after `a`. `edge(a, [b, c])` fans out; `edge(a, END)` ends that branch.
- **Fan-in.** `edge([a, b], c)` runs `c` once every source has finished, however many steps each branch takes. Throws `GraphInvalid` with fewer than two sources.
- **Conditional edge.** `route` runs after `from`'s step, on the merged state, and returns one target or an array of targets. `targets` lists every target it may return; `toMermaid()` draws each as a dashed arrow. Throws `GraphInvalid` without targets.

Throws `GraphInvalid` if `from`, or a fan-in source, is not a node yet. Targets are checked when a run starts. While a run executes, a route that returns a target outside `targets` fails it with `GraphUnknownNode`, and a route that throws fails it with `GraphNodeFailed`, `details.phase: "route"` and the thrown error as `cause`. Routes are called synchronously; return a value, not a Promise. A route that returns a Promise fails the run with a plain `TypeError`, not a `TessarGraphError`.

### start()

```ts
start(to: N | readonly N[]): this
```

Sets the nodes of the first step. An array runs them in parallel. Calling it again replaces the start.

### interruption()

```ts
interruption(definition: NodeInterruption<any, any, UpdateOf<R>>): this
```

Registers an [interruption](#definenodeinterruption) that nodes may suspend with and that `resume()` can answer. Its `resolve` must return an update of this graph's state. Throws `GraphInvalid` if the same `id` and `version` is already registered.

### nodes()

```ts
nodes(): readonly string[]
```

Node names in the order they were added. Updates of one step merge in this order.

### describe()

```ts
describe(): GraphDescription
```

What a client needs to show, start and answer the graph:

| Field | Type | Description |
| --- | --- | --- |
| `id` | `string` | Graph ID. |
| `nodes` | `string[]` | Node names, in order. |
| `mermaid` | `string` | The output of `toMermaid()`. |
| `inputJsonSchema` | `JsonObject \| null` | `inputSchema`'s input side as JSON Schema, or `null`. |
| `interruptions` | `{ id, version, responseJsonSchema }[]` | Each registered interruption; `responseJsonSchema` is JSON Schema. |

### parseInput()

```ts
parseInput(input: unknown): Partial<StateOf<R>>
```

Parses `input` with `inputSchema`, then checks it against the state: it must be an object of known fields with JSON values, and an `append()` field must be an array. Returns the parsed input. Throws `GraphInvalidInput`, with the zod error as `cause` when the schema rejected it. `run()` and `stream()` call it for you.

### run()

```ts
run(input: Partial<StateOf<R>>, options?: RunOptions): Promise<GraphResult<StateOf<R>, UpdateOf<R>>>
```

Runs the graph until it completes or suspends, and resolves with the [result](#results). Rejects with the errors of `stream()`.

### stream()

```ts
stream(input: Partial<StateOf<R>>, options?: RunOptions): AsyncGenerator<GraphEvent<StateOf<R>, UpdateOf<R>>, void>
```

Runs the graph and yields its [events](#events). Input fields are set directly, without reducers; the other fields start from their reducer's initial value.

- **Thrown when called.** `GraphInvalidInput` for bad input; `GraphInvalid` for a missing start, an edge to an unknown node, a node with no outgoing edge or a `maxSteps` that is not a positive integer. Nothing runs.
- **Thrown while iterating.** Any [run error](#error-codes), with `{ step, state, steps }` in `details`. A cancelled `signal` throws its reason.
- **Stopping early.** Breaking out of the loop aborts the running nodes.

### parseAnswers()

```ts
parseAnswers(checkpoint: GraphCheckpoint, answers: Record<string, unknown>): Map<string, unknown>
```

Checks a checkpoint against this graph and parses every answer with its interruption's `responseSchema`. Changes nothing. Returns the parsed answers by interrupt ID. Throws `GraphInvalidResume` when the checkpoint has another version or graph ID, names an unknown node, has no pending interrupts or uses an interruption that is not registered; when `answers` is not an object; or when an answer is missing, names no pending interrupt or fails its schema (with the zod error as `cause`).

### resume()

```ts
resume(checkpoint: GraphCheckpoint, answers: Record<string, unknown>, options?: RunOptions): Promise<GraphResult<StateOf<R>, UpdateOf<R>>>
```

Continues a suspended run. `answers` holds one answer per pending interrupt, keyed by interrupt ID. Suspended nodes do not run again: each answer goes through `resolve`, which returns that node's update. Updates of nodes that finished in the same step come from the checkpoint. Throws the errors of `parseAnswers()`, and `GraphStepLimit` when the checkpoint's step is not below `maxSteps`. A `resolve` that throws fails the run with `GraphNodeFailed`; one that returns a non-object fails with `GraphInvalidUpdate`.

### resumeStream()

```ts
resumeStream(checkpoint: GraphCheckpoint, answers: Record<string, unknown>, options?: RunOptions): AsyncGenerator<GraphEvent<StateOf<R>, UpdateOf<R>>, void>
```

`resume()` as events. The paused step has no new `step.start`: each answered node yields `node.end`, then the step yields `step.end`, and later steps follow as usual.

### toMermaid()

```ts
toMermaid(): string
```

Mermaid flowchart text with `start` and `end` nodes. Fixed edges are solid arrows, conditional targets are dashed arrows, and a fan-in is drawn through a small junction node. Names that are not safe Mermaid IDs, and the name `end`, get generated IDs and keep their name as the label.

`validate()`, `streamParsed()` and `resumeParsed()` are public for `runGraph` and the server but marked internal; do not call them.

## START and END

```ts
const START = "__start__";
const END = "__end__";
type End = typeof END;
```

`END` is an edge or route target that ends a branch. The run completes when no node is left to run. `START` names the start node in `toMermaid()`. Neither can be a node name.

## Reducers

Each state field has a reducer that sets its initial value and merges updates:

| Function | Field type | Update type | Initial | Merge |
| --- | --- | --- | --- | --- |
| `last<T>()` | `T \| undefined` | `T \| undefined` | `undefined` | Replaces the value. Two nodes writing it in one step fail with `GraphStateConflict`. |
| `append<T>()` | `T[]` | `T \| readonly T[]` | `[]` | Adds one item or an array of items. |
| `reduce<T>(fn, initial)` | `T` | `T` | a copy of `initial` | `fn(current, update)`. |

A field set to `undefined` in an update is not a write. A reducer that throws fails the run with `GraphInvalidUpdate`, with its error as `cause`.

| Type | Description |
| --- | --- |
| `Reducer<T, U = T>` | `{ kind: "last" \| "append" \| "reduce"; initial(): T; merge(current: T, update: U): T }`. |
| `StateShape` | `Record<string, Reducer<any, any>>`, the type of `state`. |
| `StateOf<R>` | The state type a node reads. |
| `UpdateOf<R>` | The update type a node returns: every field optional, in its update type. |

Two helpers run the reducers outside a graph:

```ts
initialState<R extends StateShape>(reducers: R, input: Partial<StateOf<R>>): StateOf<R>
mergeStep<R extends StateShape>(reducers: R, state: StateOf<R>, updates: readonly (readonly [node: string, update: object])[]): StateOf<R>
```

`initialState` builds a starting state and throws `GraphInvalidInput` like `parseInput()`. `mergeStep` merges one step's updates in the given order. It checks every update first, so it throws before applying anything: `GraphInvalidUpdate` for an unknown field and `GraphStateConflict` for two writes to one `last()` field.

## Node functions

```ts
type NodeFn<S, U> = (state: Readonly<S>, ctx: NodeContext) => U | void | Suspend | Promise<U | void | Suspend>;
```

A node reads a frozen snapshot of the state and returns the fields it changes, nothing, or `ctx.suspend(...)`. All nodes of a step get the same snapshot. Returning a non-object fails the run with `GraphInvalidUpdate`; throwing fails it with `GraphNodeFailed`, the error as `cause` and `details.node`. The first failure aborts the other nodes of the step.

### NodeContext

| Member | Type | Description |
| --- | --- | --- |
| `signal` | `AbortSignal` | Aborts when the run's `signal` aborts, a sibling node fails or the consumer stops reading. Pass it to Agent calls. |
| `step` | `number` | The step index, from 0. |
| `progress(value)` | `(value: JsonValue) => void` | Yields a `node.progress` with `progress: value` right away. Calls after the node settles are ignored. |
| `suspend(definition, payload)` | `(definition: NodeInterruption, payload: JsonValue) => Suspend` | Returns the value that suspends the run. `definition` must be registered with `.interruption()`, or the run fails with `GraphInvalid`. `payload` must be JSON. |

`Suspend` is the class of that value, with `definition` and `payload`. Create it only through `ctx.suspend`.

## defineNodeInterruption()

```ts
defineNodeInterruption<R extends z.ZodType, P extends JsonValue, U>(definition: {
  id: string;
  version: number;
  responseSchema: R;
  resolve: (response: z.output<R>, payload: P) => U;
}): NodeInterruption<R, P, U>
```

Defines what a person answers and how the answer becomes the node's update.

| Name | Type | Description |
| --- | --- | --- |
| `id` (required) | `string` | Non-empty ID. |
| `version` (required) | `number` | Integer of 1 or more. A checkpoint names the `id` and `version` it waits for, so bump `version` when the answer changes shape. |
| `responseSchema` (required) | `z.ZodType` | Parses the answer. |
| `resolve` (required) | `(response, payload) => update` | Turns the parsed answer and the suspend payload into the node's update. Must be synchronous. |

Returns a frozen `NodeInterruption`, which adds `responseJsonSchema`: `responseSchema`'s input side as JSON Schema. Throws `InvalidConfiguration` for an empty ID, an invalid version or a schema JSON Schema cannot represent.

## Events

`GRAPH_EVENT` holds the event names:

| Constant | `type` | Payload | When |
| --- | --- | --- | --- |
| `STEP_START` | `step.start` | `step`, `nodes` | A step begins with these nodes. |
| `NODE_PROGRESS` | `node.progress` | `step`, `node`, `progress` | A node called `ctx.progress(value)`. |
| `NODE_END` | `node.end` | `step`, `node`, `update` | A node finished with this update, in finishing order. On resume, an answered node's update from `resolve`. |
| `STEP_END` | `step.end` | `step`, `state` | The step's updates merged into `state`. |
| `SUSPENDED` | `graph.suspended` | `result: SuspendedResult` | The last event of a run that paused. The paused step has no `step.end`. |
| `COMPLETED` | `graph.completed` | `result: CompletedResult` | The last event of a run that finished. |

`GraphEvent<S, U>` is the union of these events.

### Results

`GraphResult<S, U>` is `CompletedResult<S, U> | SuspendedResult<S, U>`:

| Field | Type | Description |
| --- | --- | --- |
| `status` | `"completed" \| "suspended"` | |
| `state` | `S` | The state at the end. A suspended run's state does not include the paused step's updates. |
| `steps` | `StepEntry<S, U>[]` | The steps run in this call, not earlier calls. |
| `interrupts` | `GraphInterrupt[]` | Suspended only. What the run waits for. |
| `checkpoint` | `GraphCheckpoint` | Suspended only. Pass it to `resume()`. |

| Type | Fields |
| --- | --- |
| `StepEntry<S, U>` | `index`, `nodes`, `updates` (by node), `state` after the step. |
| `GraphInterrupt` | `id` (`"<step>:<node>"`), `node`, `definitionId`, `definitionVersion`, `payload`. |
| `GraphCheckpoint` | `version` (`CHECKPOINT_VERSION`), `graphId`, `step`, `state`, `joins`, `pending: { nodes, updates, suspended }`. Plain JSON that holds the whole state; keep it on the server and never accept one from a client. |

### RunOptions

| Name | Type | Default | Description |
| --- | --- | --- | --- |
| `signal` | `AbortSignal` | | Cancels the run. Running nodes see it through `ctx.signal`. |
| `maxSteps` | `number` | `DEFAULT_MAX_STEPS` (25) | Steps allowed from the beginning of the run, counting steps before a resume. Must be a positive integer. A run that would start step `maxSteps` fails with `GraphStepLimit`. |

### Constants

| Name | Value | Description |
| --- | --- | --- |
| `DEFAULT_MAX_STEPS` | `25` | Default `maxSteps`. |
| `CHECKPOINT_VERSION` | `1` | The checkpoint format version. `resume()` rejects other versions. |

## runGraph()

```ts
runGraph<R extends StateShape>(store: GraphStore, graph: Graph<R, any>, input: unknown, options?: RunGraphOptions): AsyncGenerator<GraphRunnerEvent<StateOf<R>, UpdateOf<R>>, void>
```

Runs a graph and stores it: it creates a run, saves each step and finishes the run as `suspended`, `completed`, `failed` or `cancelled`. Input, wiring and `maxSteps` are checked before the run is created, and their errors are thrown.

| Name | Type | Default | Description |
| --- | --- | --- | --- |
| `scope` | `Scope` | `{}` | Stored with the run. |
| `runId` | `string` | generated | Run ID. The store throws `GraphRunConflict` if the graph already has it. |
| `signal` | `AbortSignal` | | Cancels the run. The run is stored as `cancelled`, then the abort reason is thrown. |
| `maxSteps` | `number` | `25` | See [RunOptions](#runoptions). |

- **A failed run** is stored as `failed` with its error, and the stream ends with `graph.failed` instead of throwing. The stored error keeps its `cause` but drops `state` and `steps`, which the step records hold.
- **Stopping early.** A consumer that stops reading leaves the run stored as `cancelled`.
- **A refused outcome.** If the store refuses the final state or checkpoint, the run is stored as `failed` with the store's error and the stream ends with `graph.failed`. If the store refuses that too, its error is thrown and the run stays `running`.
- **Non-JSON state.** State and updates must be JSON to be stored; otherwise the run fails with `GraphInvalidUpdate`.

## resumeGraph()

```ts
resumeGraph<R extends StateShape>(store: GraphStore, graph: Graph<R, any>, runId: string, answers: Record<string, unknown>, options?: ResumeGraphOptions): AsyncGenerator<GraphRunnerEvent<StateOf<R>, UpdateOf<R>>, void>
```

Resumes a stored suspended run with its stored checkpoint. Options are `scope`, `signal` and `maxSteps`. Everything is checked before the run is claimed, so a rejected resume changes nothing and the run stays `suspended`:

- `GraphRunNotFound` if the run does not exist in `scope`;
- `GraphRunConflict` if it is not `suspended`, or another resume claimed it first;
- `GraphInvalidResume` for bad answers, and `GraphStepLimit` outside the step budget, as in [`resume()`](#resume).

After the claim it behaves like `runGraph`.

### Runner events

`GraphRunnerEvent<S, U>` adds two events to the [graph events](#events). `GRAPH_RUNNER_EVENT` holds their names:

| Constant | `type` | Payload | When |
| --- | --- | --- | --- |
| `STARTED` | `graph.started` | `graphId`, `runId`, `startedAt` | First event, once the run is created or claimed; `startedAt` is the stored run's `createdAt`. |
| `FAILED` | `graph.failed` | `error: ErrorInfo` | Last event of a failed run, after it is stored. |

## GraphStore

Persistence for graph runs. A store keeps one record per run and one per finished step. `claim`, `step` and `finish` compare and set on the run's `version` and status; `version` starts at a random value and goes up by one on each change.

```ts
interface GraphStore {
  create(run: CreateGraphRun): Promise<GraphRun>;
  claim(graphId: string, runId: string, version: number, query?: StateQuery): Promise<GraphRun>;
  step(graphId: string, runId: string, version: number, step: StepEntry<JsonObject>): Promise<GraphRun>;
  finish(graphId: string, runId: string, version: number, outcome: GraphRunOutcome): Promise<GraphRun>;
  get(graphId: string, runId: string, query?: StateQuery): Promise<GraphRun | null>;
  list(query: GraphRunsQuery): Promise<Page<GraphRun>>;
  steps(graphId: string, runId: string, query?: StateQuery & PageOptions): Promise<Page<GraphStepRecord>>;
  delete(graphId: string, runId: string, query?: StateQuery): Promise<boolean>;
  close(): Promise<void>;
}
```

| Method | Behavior |
| --- | --- |
| `create` | Stores a new `running` run. `CreateGraphRun` is `{ graphId, runId?, scope?, input }`. Throws `GraphRunConflict` if the graph already has `runId`. |
| `claim` | Moves a `suspended` run at `version` to `running`. |
| `step` | Stores a step of a `running` run at `version` and sets the run's `state`. Throws `GraphRunConflict` if that step index is stored. |
| `finish` | Stores the outcome of a `running` run at `version`. |
| `get` | The run, or `null` if it does not exist or does not match `scope`. |
| `list` | The graph's runs, newest first, filtered by `status` and `scope`. `GraphRunsQuery` is `{ graphId, status?, scope?, limit?, cursor? }`. |
| `steps` | A run's steps in index order; an empty page if the run does not match `scope`. |
| `delete` | Deletes a run and its steps. Returns `false` if it does not exist in `scope`. |
| `close` | Releases the store. Database stores leave your connection open. |

`claim`, `step` and `finish` throw `GraphRunNotFound` for an unknown run and `GraphRunConflict` when the version or status does not match. Pages hold up to `limit` items (default 50, 1 to 200, else `InvalidConfiguration`) and a `nextCursor`; a cursor from another query throws `InvalidCursor`. A scope matches when the run has every key of the query scope with the same value.

### GraphRun

| Field | Type | Description |
| --- | --- | --- |
| `graphId`, `runId` | `string` | |
| `scope` | `Scope` | |
| `status` | `GraphRunStatus` | See below. |
| `version` | `number` | Compare-and-set version. |
| `input` | `JsonValue` | The run input. |
| `state` | `JsonObject \| null` | State after the last stored step or outcome; `null` before the first step. |
| `interrupts` | `GraphInterrupt[]` | Pending interrupts while `suspended`, otherwise `[]`. |
| `checkpoint` | `GraphCheckpoint \| null` | Set while `suspended`. |
| `error` | `ErrorInfo \| null` | Set when `failed` or `cancelled`. |
| `createdAt`, `updatedAt` | `string` | ISO times. |

`GRAPH_RUN_STATUS` holds the statuses, typed `GraphRunStatus`:

| Constant | Value | Meaning |
| --- | --- | --- |
| `RUNNING` | `running` | Created, claimed or between steps. |
| `SUSPENDED` | `suspended` | Waiting for answers. |
| `COMPLETED` | `completed` | Finished. |
| `FAILED` | `failed` | Failed with `error`. |
| `CANCELLED` | `cancelled` | Aborted, or its consumer stopped reading. |

`GraphStepRecord` has `graphId`, `runId`, `index`, `nodes`, `updates`, `state` and `createdAt`. `GraphRunOutcome` is `{ status: "suspended", state, interrupts, checkpoint }`, `{ status: "completed", state }` or `{ status: "failed" | "cancelled", error }`.

### MemoryGraphStore

```ts
new MemoryGraphStore()
```

A `GraphStore` in process memory, for tests and development. Runs are lost when the process exits.

### Database stores

| Factory | Entry | Options |
| --- | --- | --- |
| `createLibsqlGraphStore(options)` | `@tessar/libsql/graph` | `database` (required): a `libsql` `Database`; `namespace`: table name prefix. |
| `createPostgresqlGraphStore(options)` | `@tessar/postgresql/graph` | `pool` (required): a `pg` `Pool`; `schema`: PostgreSQL schema, default `tessar`. |
| `createMongoDBGraphStore(options)` | `@tessar/mongodb/graph` | `database` (required): a MongoDB `Db`; `namespace`: collection name prefix. Needs a replica set or sharded deployment. |

Each returns `Promise<GraphStore>` and creates its `tessar_graph_runs` and `tessar_graph_steps` tables or collections the first time it opens. The options are the package's storage options. `@tessar/graph` is an optional peer dependency of each package.

### Store-author helpers

To write your own `GraphStore`, read the current run, call one of these and write the result atomically. Each check throws before anything changes.

| Function | Description |
| --- | --- |
| `prepareGraphRun(run: CreateGraphRun): GraphRun` | Builds a new `running` run with a generated `runId` if none is given and a random starting version. |
| `claimGraphRun(run, version): GraphRun` | The claimed run. Throws `GraphRunConflict` unless it is `suspended` at `version`. |
| `stepGraphRun(run, version, step): { run, step }` | The changed run and the `GraphStepRecord` to store. Throws `GraphRunConflict` unless it is `running` at `version`. |
| `finishGraphRun(run, version, outcome): GraphRun` | The finished run. Throws `GraphRunConflict` unless it is `running` at `version`. |
| `graphRunNotFound(runId): never` | Throws `GraphRunNotFound`. |
| `graphRunAlreadyExists(runId): never` | Throws `GraphRunConflict` for a duplicate `runId`. |
| `graphStepAlreadyExists(runId, index): never` | Throws `GraphRunConflict` for a step index already stored. |
| `graphRunsBinding(query): string` | The binding of a run listing; a cursor only continues the query that made it. |
| `graphStepsBinding(graphId, runId, scope?): string` | The binding of a step listing. |
| `graphRunsAfter(options, binding): [createdAt, runId] \| null` | Where a run listing continues. Throws `InvalidCursor` for a cursor of another query or a rewritten position. |
| `graphStepsAfter(options, binding): number \| null` | Where a step listing continues: after this step index. Throws `InvalidCursor` like `graphRunsAfter`. |
| `graphPage(rows, limit, binding, key): Page<T>` | Builds a page from up to `limit + 1` ordered rows; the extra row only signals a next page. |

## graphStoreConformance()

```ts
import { graphStoreConformance } from "@tessar/graph/testing";

graphStoreConformance(name: string, factory: () => Promise<GraphStore>): void
```

Registers a Vitest `describe(name)` block with the behavior every `GraphStore` must pass: creating runs, duplicate IDs, steps, compare-and-set conflicts, a single winning claim, outcomes, scope filters, paging and cursors, deletion and immutable results. Each test calls `factory` for a fresh store and closes it afterwards.

```ts
import { MemoryGraphStore } from "@tessar/graph";
import { graphStoreConformance } from "@tessar/graph/testing";

graphStoreConformance("memory store", async () => new MemoryGraphStore());
```

## CLI

`tessar graph` in `@tessar/cli` runs the graphs registered on the default `Tessar` export of `src/index.ts`. It loads `.env`, then runs them in its own process, so Agent nodes make real model requests. Each run and resume goes through [`runGraph`](#rungraph) and [`resumeGraph`](#resumegraph) with the graph's registered store.

| Command | Description |
| --- | --- |
| `tessar graph list` | Prints each registered graph ID and its node names. |
| `tessar graph run <graphId> (--input <json> \| --input-file <path>)` | Runs the graph. Pass exactly one of `--input` and `--input-file`. |
| `tessar graph resume <graphId> <runId> --answer <json> [--interrupt <id>]` | Resumes a suspended run. |
| `tessar graph runs <graphId> [--status <status>]` | Prints the first page of runs, newest first, as `runId status updatedAt`. `--status` is one of the [run statuses](#graphrun). |
| `tessar graph draw <graphId> [-o <file>]` | Prints the `toMermaid()` text, or writes it to `<file>`. |

- **Output.** `run` and `resume` print the `runId`, each step with its nodes, each `ctx.progress()` value and each node as it finishes. A completed run prints its final state. A suspended run prints each interrupt's ID and payload, and the `resume` command to answer it.
- **Answers.** `--answer` answers the single pending interrupt, or the one named by `--interrupt`. A resume must answer every pending interrupt, so with several, pass one JSON object keyed by interrupt ID.
- **Stores.** `resume` and `runs` run in a new process, so they need a persistent `GraphStore`. With `MemoryGraphStore` they find no runs, and the CLI says so.
- **Exit code.** A failed run, a usage error or any other error exits with 1. Usage errors are reported before the project loads.
- **Cleanup.** After the command, the CLI calls `tessar.shutdown()` and exits, even if a store connection is still open.

## Errors

Errors are `TessarGraphError`, a `TessarError` with a `code` from `GRAPH_ERROR_CODE` (type `GraphErrorCode`). Check them with `TessarGraphError.isInstance(error)`. Errors raised while a run executes carry `{ step, state, steps }` in `details`, with `node` when a node caused them. Empty IDs and schemas JSON Schema cannot represent use core's `InvalidConfiguration`.

### Error codes

| Constant | Code | Thrown when |
| --- | --- | --- |
| `INVALID` | `GraphInvalid` | The definition is wrong: a reserved or duplicate node name, an edge from an unknown node, a fan-in with fewer than two sources, a conditional edge without targets, a duplicate interruption. At run start: no start, an edge to an unknown node, a node with no outgoing edge, or `maxSteps` that is not a positive integer. During a run: a node suspends with an unregistered interruption. |
| `INVALID_INPUT` | `GraphInvalidInput` | `inputSchema` rejects the input, or the input is not an object, has an unknown field, a non-array `append()` field or a non-JSON value. |
| `UNKNOWN_NODE` | `GraphUnknownNode` | A route returns a target outside its `targets`. |
| `INVALID_UPDATE` | `GraphInvalidUpdate` | A node or `resolve` returns a non-object, an update writes an unknown field, a reducer throws, a suspended state, update or payload is not JSON, or `runGraph` cannot store non-JSON state. |
| `STATE_CONFLICT` | `GraphStateConflict` | Two nodes write the same `last()` field in one step. `details` has `field` and `nodes`. |
| `JOIN_INCOMPLETE` | `GraphJoinIncomplete` | The run ends while a fan-in still waits for some of its sources. |
| `STEP_LIMIT` | `GraphStepLimit` | The run reaches `maxSteps`, or a resume's pending step is outside it. |
| `NODE_FAILED` | `GraphNodeFailed` | A node, a route (`details.phase: "route"`) or a `resolve` throws. The original error is `cause`. |
| `INVALID_RESUME` | `GraphInvalidResume` | A checkpoint or answers are rejected; see [`parseAnswers()`](#parseanswers). |
| `RUN_NOT_FOUND` | `GraphRunNotFound` | `resumeGraph` or a store method names a run that does not exist in scope. |
| `RUN_CONFLICT` | `GraphRunConflict` | A duplicate `runId` or step, a stale `version`, a run in the wrong status, or a second concurrent resume. |

## Related

- [Graphs guide](../docs/graph.md)
- [HTTP API: graphs](http-api.md#graphs)
- [Persist conversations](../integrations/storage.md)
- [Errors](errors.md)
- [Agent](agent.md)
