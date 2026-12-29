---
title: Store runs
description: "Save a run after every step, so it survives a restart."
---

# Store runs

Without a store, a run lives in your process. With one, you can resume it tomorrow, list past runs and recover after a crash.

## Use a graph store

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

```mermaid
%% How the status of a stored run changes: running becomes completed, suspended, failed, stopped or cancelled; resume and recover make it running again.
flowchart LR
  start(["start"]) --> running
  running -- "no node is left" --> completed
  running -- "asks a person" --> suspended
  suspended -- "resume" --> running
  running -- "a node fails" --> failed
  failed -- "recover" --> running
  running -- "maxSteps" --> stopped
  running -- "abort" --> cancelled
```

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
- **Rejected resumes change nothing.** Every check in [Wait for a person](suspend-and-resume.md#wait-for-a-person) runs before the claim, so the run stays `suspended` and can be answered again.
- **Checkpoint resumes are not stored.** `{ resume: { checkpoint, answers } }` with a `store` rejects with `InvalidConfiguration`; resume a stored run by `runId`.
- **Scope.** `get()`, `list()`, `steps()`, `agents()`, `delete()` and a resume only find a run whose scope has every key of the query scope with the same value.
- **Reading runs.** `store.list({ graphId: "report", status: "suspended", scope })` pages through runs, newest created first (descending `createdAt`, then `runId`). `store.steps("report", runId, { scope })` returns each stored step with its nodes, updates and state.
- **Reading what Agents did.** `store.agents("report", runId, { scope })` returns each Agent that a node called with `ctx.signal`: its model calls, tool calls and messages, stored with the step at no extra commit. Failed, suspended and cancelled steps keep theirs too. See [Agents in a graph](state-and-nodes.md#agents-in-a-graph).
- **Retry a failed run, or recover a crashed one.** `report.run({ recover: { runId } }, { store, scope })` continues a stored run from the step after its last stored one, as an Agent's `{ recover }` retries a failed execution. For a `failed` run, the step that failed runs again from the state before it. A run whose process died stays `running`: its writer renews a 5-minute lease (`leaseExpiresAt`) while it runs, and the recover can claim it once that expires. A live lease, a `completed`, `stopped` or `cancelled` run, or a second concurrent recover rejects with `GraphRunConflict`, and the old writer of a crashed run, if it still runs, stops at its next write; see [Recover a failed or crashed run](../../reference/graph.md#recover-a-failed-or-crashed-run).
- **Outcomes the store refuses.** If the store cannot save the final state or checkpoint, for example because it is larger than the database accepts, the run is stored and reported as `failed` with the store's error. If the store cannot save even that, or a step write fails, the store's error rejects the call.

### Database stores

`MemoryGraphStore` loses its runs when the process exits. To keep them, use the graph store of a database package. Each one creates its tables or collections the first time it opens: `graph_runs`, `graph_steps` and `graph_agents`. If something of your own in the database already has one of these names, opening fails with `InvalidConfiguration`: set `namespace` for libSQL and MongoDB (`namespace: "app"` creates `app_graph_runs`), or another `schema` for PostgreSQL. You own the connection: `store.close()` leaves it open, and later calls on the store reject `Disposed`. Install `@beavory/graph` beside the database package.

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

To keep runs somewhere else, implement the `GraphStore` interface and check it with `graphStoreConformance()` from `@beavory/graph/testing`; see [GraphStore](../../reference/graph.md#graphstore).
