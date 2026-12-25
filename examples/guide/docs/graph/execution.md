---
title: How a run executes
description: "The order of a run, how it ends and what the outcome holds."
---

# How a run executes

Read this page when you need to know exactly what runs when, for example to understand a trace or a stored run.

## Step by step

1. **Before anything runs.** `run()` and `stream()` check the wiring (a start exists, every edge points to a known node, every node has an outgoing edge), the options and the `signal`, then parse the input and the [context](context-and-input.md#pass-run-context). A resume checks its checkpoint and answers instead of the input. Any error here rejects `run()`, and `stream()` throws when you call it, except for a resume by `runId`: it reads the stored run when iteration starts, so `stream()` throws the store's and the answers' errors on the first iteration.
2. **Initial state.** Each input field is the schema's output. Every other field starts at its reducer's initial value.
3. **Start.** The run emits `graph.started` with its `runId` and `startedAt`.
4. **Start a step.** If the run has already used `maxSteps` steps, it ends `stopped` with reason `GraphStepLimit`. Otherwise it emits `step.start` with the nodes of the step.
5. **Run the nodes.** Every node of the step starts at once with the same frozen snapshot. Each one that finishes emits `node.end` with its update, in the order they finish. The first node that throws aborts its siblings through `ctx.signal` and fails the run.
6. **Pause, if asked.** If any node returned `ctx.suspend()`, the run waits for the other nodes of the step, then ends with `graph.suspended`. The updates of the step are kept in the checkpoint, not merged, but they are checked as a merge would check them: an invalid update or two writes to one `last()` field fail the run instead of pausing it.
7. **Merge.** Each update is parsed by the field schemas, then merges in the order the nodes were added, and the step emits `step.end` with the new state.
8. **Pick the next step.** Each node's fixed edges and routes run on the merged state. A fan-in whose sources have all finished adds its target. Nodes that several edges point to run once.
9. **End.** When the next step has no nodes, the run ends with `graph.end` and a `completed` outcome. Otherwise it goes back to 4. A failure or an abort at any point after 3 also ends with `graph.end`, with a `failed` or `cancelled` outcome.

## End a run

`END` is a target, not a node. Use it in a fixed edge, `.edge("decide", END)`, or return it from a route. It ends that branch. The run completes when no node is left to run, so with parallel branches the run continues until every branch has ended.

### The outcome

`run()` resolves with one outcome, and the last event of `stream()` carries the same one. Its `status` says how the run ended, and `reason` why, with the same values an [Agent outcome](../agents/index.md#how-an-execution-runs) uses; an Agent's `interrupted` has no graph equivalent:

| `status` | When | What you have |
| --- | --- | --- |
| `"completed"` | No node was left to run | `state` is the final state; `reason` and `error` are `null` |
| `"suspended"` | A node is [waiting for a person](suspend-and-resume.md#wait-for-a-person) | `interrupts` lists what it waits for, `checkpoint` continues it, `endedAt` is `null` |
| `"stopped"` | The run reached `maxSteps` | `reason` is `"GraphStepLimit"`, `error` is `null`; `state` is the state after the last step |
| `"failed"` | A node, route, reducer or update failed | `error` says why and `reason` is its code; `state` is the state before the step that failed. See [Handle failures](errors.md#handle-failures) |
| `"cancelled"` | The `signal` aborted after the run started | `reason` is a string abort reason, else `"Cancelled"`, as an Agent records it; `error` is `null`; `state` is the state before the step that was running |

`run()` resolves in all of these cases, so check `status` before you use the state. It rejects only when nothing ran or the run could not be stored; see [Handle failures](errors.md#handle-failures).
