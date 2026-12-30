---
title: Store runs
description: "Save a run after every step, so it survives a restart."
---

# Store runs

Without storage, a run lives in your process and nothing of it is kept. With storage, you can resume it tomorrow, list past runs and recover after a crash.

## Give the graph a storage

Pass `storage` to the graph to save a run after every step. Any [storage](../storage.md#choose-storage) works; this one keeps the runs in a file:

```ts
// src/storage.ts
import { LibsqlStorage } from "@beavory/libsql";
import Database from "libsql";

const database = new Database("./app.db"); // your connection: Beavory never closes it
export const storage = new LibsqlStorage({ database });
```

```ts
// src/graph.ts, the graph of the previous page
import { storage } from "./storage.js";

export const report = new Graph({ id: "report", state, storage })
  .node("research", research)
  // ... the other nodes and edges stay the same
```

The checkpoint is stored too, so a resume needs only the run ID:

```ts
// src/stored.ts
import { approval } from "./approval.js";
import { report } from "./graph.js";
import { storage } from "./storage.js";

const scope = { userId: "u1" };
const paused = await report.run({ topic: "solid-state batteries" }, { scope });

// Later, maybe after a restart: read the run and answer it.
const runs = await storage.graph();
const run = await runs.get("report", paused.runId, { scope });
if (run?.status === "suspended") {
  const answers = [{ interrupt: { id: run.interrupts[0]!.id, definitionId: approval.id }, value: { approved: true } }];
  const done = await report.run({ resume: { runId: run.runId, answers } }, { scope });
  console.log(done.status, done.state.approved); // "completed" true
}
```

A graph registered on [`new Beavory({ storage, graphs: [report] })`](server-and-cli.md#serve-graphs-over-http) uses the storage of that `Beavory` and needs none of its own. If neither has one, the runs are kept in memory and are lost when the process stops.

The outcome is the same as without storage, and `graph.started` carries the stored run's `runId` and its `createdAt` as `startedAt`. A stored run's `interrupts` are untyped, so the answer names `definitionId: approval.id` to get the typed `value`. A stored run has a status:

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
| `failed` | A node, route, update or the storage failed; `error` says why and `reason` is its code |
| `cancelled` | The `signal` aborted; `reason` says why |

- **Options.** `runId` names the new run, so a retried call cannot create it twice (`GraphRunConflict`); without it, Beavory generates one. `scope` is stored with the run. Both need storage, or the call rejects with `InvalidConfiguration`. A resume names its run in `resume.runId`, never in the `runId` option.
- **What is stored.** The run keeps the input as the state schema's output and the parsed `context` (`null` without a `contextSchema`); a resume stores the context it ran with.
- **Failures are stored.** A failed run is saved with its error, and its outcome is `failed`. A stored run keeps its outcome's `reason` as well. Bad input, wiring, context or answers still reject, before a run is created or claimed, so nothing is stored for them.
- **One resume wins.** A resume claims the run before it continues. A second resume of the same run, or a resume of a run that is not `suspended`, rejects with `GraphRunConflict`. A run that does not exist in `scope` rejects with `GraphRunNotFound`.
- **Rejected resumes change nothing.** Every check in [Wait for a person](suspend-and-resume.md#wait-for-a-person) runs before the claim, so the run stays `suspended` and can be answered again.
- **Checkpoint resumes are not stored.** `{ resume: { checkpoint, answers } }` on a graph with storage rejects with `InvalidConfiguration`; resume a stored run by `runId`.
- **Scope.** `get()`, `list()`, `steps()`, `agents()`, `delete()` and a resume only find a run whose scope has every key of the query scope with the same value.
- **Reading runs.** `runs` above is the [`GraphStore`](../../reference/graph.md#graphstore) of the storage. `runs.list({ graphId: "report", status: "suspended", scope })` pages through runs, newest created first (descending `createdAt`, then `runId`). `runs.steps("report", runId, { scope })` returns each stored step with its nodes, updates and state.
- **Reading what Agents did.** `runs.agents("report", runId, { scope })` returns each Agent that a node called with `ctx.signal`: its model calls, tool calls and messages, stored with the step at no extra commit. Failed, suspended and cancelled steps keep theirs too. See [Agents in a graph](state-and-nodes.md#agents-in-a-graph).
- **Retry a failed run, or recover a crashed one.** `report.run({ recover: { runId } }, { scope })` continues a stored run from the step after its last stored one, as an Agent's `{ recover }` retries a failed execution. For a `failed` run, the step that failed runs again from the state before it. A run whose process died stays `running`: its writer renews a 5-minute lease (`leaseExpiresAt`) while it runs, and the recover can claim it once that expires. A live lease, a `completed`, `stopped` or `cancelled` run, or a second concurrent recover rejects with `GraphRunConflict`, and the old writer of a crashed run, if it still runs, stops at its next write; see [Recover a failed or crashed run](../../reference/graph.md#recover-a-failed-or-crashed-run).
- **Outcomes the database refuses.** If the database cannot save the final state or checkpoint, for example because it is larger than the database accepts, the run is stored and reported as `failed` with the database's error. If it cannot save even that, or a step write fails, the error rejects the call.

### Databases

[`LibsqlStorage`, `PostgresqlStorage` and `MongoDBStorage`](../storage.md#choose-storage) all store graph runs. The tables `graph_runs`, `graph_steps` and `graph_agents` are created the first time a graph uses the storage, beside your own tables; to set them apart, see [Share the database with your application](../storage.md#share-the-database-with-your-application). MongoDB needs a replica set or a sharded deployment, because Beavory uses transactions.

To keep runs somewhere else, see [Write your own](../storage.md#write-your-own).
