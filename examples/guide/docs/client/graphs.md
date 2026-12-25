---
title: Run graphs
description: "Start, stream and resume a graph over HTTP."
---

# Run graphs

Graphs registered on the server can be run from the client too.

## Run a graph

`getGraph(id)` returns a handle for a [graph](../graph/index.md) registered on the server:

```ts
const review = client.getGraph("review");

const run = await review.run({ text: "Refund order 42" });
console.log(run.status, run.runId);

const events = await review.stream({ text: "Refund order 43" });
console.log("run", events.runId);
for await (const event of events) {
  if (event.type === "node.end") console.log("finished", event.node);
  if (event.type === "graph.suspended") console.log(event.outcome.interrupts);
}

const runs = await review.runs.list({ status: "suspended" });
for (const waiting of runs.items) {
  const answers = [{ interrupt: waiting.interrupts[0]!, value: { ok: true } }];
  const done = await review.run({ resume: { runId: waiting.runId, answers } });
  console.log(done.status, done.state);
}
```

- **The same two methods as `Graph`.** `run()` and `stream()` take the run's input, `{ resume: { runId, answers } }` to continue a suspended run, or `{ recover: { runId } }` to retry a failed run, as an Agent recover retries a failed execution, or continue a run whose process crashed once its lease expired (409 `GraphRunConflict` while the lease is live, or for a run that completed, stopped or was cancelled). As in core, a recover with any other key beside it rejects with `InvalidConfiguration` before any request. Each answer is `{ interrupt, value }`: pass the run's interrupt as is; only its `id` is sent. Answering a run that is not suspended fails with 409 `GraphRunConflict`.
- **`run()`** waits until the run completes, stops, fails, suspends or is cancelled, and resolves with its outcome (`graphId`, `runId`, `status`, `reason`, `state`, `interrupts`, `error`, `startedAt`, `endedAt`), whose `status` and `reason` mean what they mean on an Agent outcome. A stopped, failed or cancelled run resolves; it does not throw.
- **Options are the graph's call options.** `{ runId }` names a new run, so it is retried safely: a retry with the same id fails with 409 `GraphRunConflict`, and `runs.get(runId).info()` reads the run the first request started. `{ maxSteps }` sets the step limit, `{ context }` the context the graph's `contextSchema` parses, and `{ scope }` the run's scope. A resume or recover names its run in `resume.runId` or `recover.runId` and takes no `runId` option.
- **`stream()`** yields every event in order: `graph.started`, then `step.start`, `node.progress`, `node.end` and `step.end` for each step, then `graph.suspended` or `graph.end`. Both carry the run's `outcome`; `graph.end` covers completed, stopped, failed and cancelled runs. No event is skipped. The stream's `runId` comes from the response's `beavory-run-id` header, before the first event.
- **Aborting `signal` cancels what the call runs**, as for an Agent ([Cancel runs](cancel.md#stop-a-run)): `run()` resolves with the `cancelled` outcome and a stream ends with its cancelled `graph.end`. A run that suspended keeps its questions, and a `resume` or `recover` aborted before it starts rejects with the signal's reason and leaves the run as it was. Cancel a suspended run with `runs.get(runId).abort()`.
- **Leaving a graph stream does not cancel the run.** Read it later with `runs.get(runId).info()` and its steps with `runs.get(runId).steps()`.
- **`runs.get(runId).abort({ reason })`** stops a running run: its nodes see `ctx.signal` abort, and the call resolves once the run is stored as `cancelled`. It cancels a suspended run too, and one whose process crashed once its lease expired, as an Agent abort cancels a stored execution. A run that already ended fails with 409 `GraphRunConflict`, as an ended Agent execution answers 409.

`client.listGraphs()` and `review.info()` describe the graphs, including their input schema and a Mermaid diagram.
