---
title: Suspend and resume
description: "Pause a graph for a person's answer, and continue the run with it."
---

# Suspend and resume

A step can wait for a person: approve the summary, pick a supplier, correct a number. The run pauses at that node and continues from it with the answer.

## Wait for a person

A node pauses the run by returning `ctx.suspend(definition, payload)`. The definition says what the person sees, what the answer looks like and how it becomes a state update. Add an approval step to `report`:

```mermaid
%% The report graph with an approve step after analyze.
%% run An editor approves
%% step research | topic = "solid-state batteries"; notes = ["The electrolyte is solid. It does not burn, but costs more to make."]; rounds = 1 | The researcher adds its notes.
%% step analyze | topic = "solid-state batteries"; notes = ["The electrolyte is solid. It does not burn, but costs more to make."]; rounds = 1; summary = "Solid-state batteries are safer than liquid ones, but cost more to make."; ready = true | ready is true, so the route picks approve.
%% pause approve | topic = "solid-state batteries"; notes = ["The electrolyte is solid. It does not burn, but costs more to make."]; rounds = 1; summary = "Solid-state batteries are safer than liquid ones, but cost more to make."; ready = true | approve returns ctx.suspend(). The run stops here, for a minute or a week, and nothing is running.
%% answer approve | topic = "solid-state batteries"; notes = ["The electrolyte is solid. It does not burn, but costs more to make."]; rounds = 1; summary = "Solid-state batteries are safer than liquid ones, but cost more to make."; ready = true; approved = true | You call run() with the answer. approve does not run again: resolve() turns the answer into its update.
%% end done | topic = "solid-state batteries"; notes = ["The electrolyte is solid. It does not burn, but costs more to make."]; rounds = 1; summary = "Solid-state batteries are safer than liquid ones, but cost more to make."; ready = true; approved = true | The fixed edge leads to END, and the run is completed.
flowchart TD
  start(["start"]) --> research
  research --> analyze
  analyze -. "needs more notes" .-> research
  analyze -. "ready" .-> approve
  analyze -. "3 rounds, not ready" .-> done(["end"])
  approve --> done
```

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

## Answer and continue

```mermaid
%% Your app runs the graph, gets a suspended outcome, asks a person and resumes the run with the answer.
sequenceDiagram
  participant Graph
  participant App as Your app
  participant Person
  App->>Graph: run(input)
  Graph-->>App: suspended
  App->>Person: show the summary
  Person-->>App: approved
  App->>Graph: run(resume)
  Graph-->>App: completed
```

`run()` resolves with `status: "suspended"` once the summary is ready. Answer each interrupt with `{ resume }` as the first argument of `run()` or `stream()`:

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
- **Keep checkpoints in the process.** A checkpoint is plain JSON that holds the whole state and context. Anyone who can edit it can change the state, so never accept one from a client. A graph's [storage](storage.md#give-the-graph-a-storage) keeps it for you, and the server never sends it.

## When an answer is rejected

A resume is checked before anything runs, and a rejected one changes nothing, so you can answer again:

| Problem | Error |
| --- | --- |
| An answer names no pending interrupt | `InterruptNotFound` |
| An interrupt has no answer, or two | `InvalidConfiguration` |
| A `value` fails the `responseSchema` | `InvalidData`, `details.target` `"response"`, `details.interruptId` |
| The graph changed: another graph ID or checkpoint version, a pending node it no longer has, an interruption version no longer registered, a checkpoint context but no `contextSchema` now, or a `contextSchema` now but no checkpoint context and no new `context` | `ResumeIncompatible` |

A pending step already at `maxSteps` is not rejected: the resume ends `stopped` with reason `GraphStepLimit`, as an Agent resume past its `maxTurns` stops.

`stream({ resume })` starts with `graph.started`. A checkpoint resume gets a new `runId`, since nothing stores it. The paused step has no new `step.start`: each answered node yields `node.end` with the update from its answer, then the step yields `step.end`, and later steps follow as usual.
