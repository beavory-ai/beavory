---
title: Streaming
description: "Follow a run step by step, and send typed progress from a node."
---

# Streaming

A workflow with several Agents can take minutes. Stream it to show which step is running.

## Read a run's events

`stream()` runs the graph and yields an event as the run starts, as each step starts and ends, as each node finishes, and for each `ctx.progress()`:

```ts
// src/stream.ts
import { report } from "./graph.js";

for await (const event of report.stream({ topic: "solid-state batteries" })) {
  if (event.type === "step.start") console.log(`\nstep ${event.step}:`, event.nodes.join(", "));
  if (event.type === "node.progress") process.stdout.write(String(event.progress));
  if (event.type === "graph.end") console.log("\n", event.outcome.status, event.outcome.state.summary);
}
```

The run starts with `graph.started`, then each step yields its events in this order:

```mermaid
%% The order of events: graph.started, then step.start, node.progress and node.agent, node.end and step.end for each step, then graph.end.
flowchart TD
  started(["graph.started"]) --> stepStart["step.start"]
  stepStart --> progress["node.progress, one per ctx.progress()<br/>node.agent, as an Agent works"]
  progress --> nodeEnd["node.end, one per node"]
  nodeEnd --> stepEnd["step.end"]
  nodeEnd -->|"a node asks a person"| suspended(["graph.suspended"])
  stepEnd -->|"next step"| stepStart
  stepEnd -->|"no node is left"| graphEnd(["graph.end"])
```

Each event carries its own data:

```ts
// { type: "graph.started", graphId: "report", runId: "…", startedAt: "…" }   once
// { type: "step.start", step: 0, nodes: ["research"] }
// { type: "node.progress", step: 0, node: "research", progress: "Solid-state" }   one per ctx.progress()
// { type: "node.agent", step: 0, node: "research", agent: { streamId: "…", agentId: "researcher", records: […], messages: […] } }   as an Agent works
// { type: "node.end", step: 0, node: "research", update: { notes: "…", rounds: 1 } }
// { type: "step.end", step: 0, state: { topic: "…", notes: ["…"], rounds: 1, … } }
```

- The last event is `graph.suspended` or `graph.end`, each with the same `outcome` that `run()` resolves with. `graph.end` covers completed, stopped, failed and cancelled runs.
- `node.end` events come in the order nodes finish. `step.end` holds the state merged in node order.
- A step that pauses has `step.start` and a `node.end` for each node that returned an update, then `graph.suspended`. It has no `step.end`.
- Breaking out of the loop only stops reading, as with an [Agent stream](../agents/streaming.md): the run goes on to its end, and the storage keeps its outcome. To stop the run, pass `{ signal }` and abort it, also after you left the loop; a stream you still read then ends with `graph.end` and a `cancelled` outcome.

### Watch the Agents

When a node calls an Agent with `ctx.signal`, the graph's stream also tells what that Agent does. Each `node.agent` event carries what changed since the last one: new or changed records (`streams`, `turns`, `model_attempts`, `tool_executions`), each whole, and new messages. You write no code in the node for it. It reports finished steps of the Agent, not text as it is typed; forward that with `ctx.progress()`.

### Typed progress

A node's `progressSchema` parses each `ctx.progress()` value, and `node.progress` events of that node carry the schema's output. Without one, a node may report any JSON value:

```ts
import { END, Graph, last, reduce } from "@beavory/graph";
import { z } from "zod";

const index = new Graph({
  id: "index",
  state: { files: last(z.array(z.string())), indexed: reduce(z.number().int(), (total, added) => total + added, 0) },
})
  .node(
    "scan",
    (s, ctx) => {
      s.files.forEach((file, position) => ctx.progress({ file, done: position + 1, total: s.files.length }));
      return { indexed: s.files.length };
    },
    { progressSchema: z.object({ file: z.string(), done: z.number().int(), total: z.number().int() }) },
  )
  .start("scan")
  .edge("scan", END);

for await (const event of index.stream({ files: ["a.md", "b.md"] })) {
  if (event.type === "node.progress" && event.node === "scan") console.log(`${event.progress.done}/${event.progress.total} ${event.progress.file}`);
}
```

- Checking `event.node` narrows `event.progress` to that node's schema output.
- A value the schema rejects, or one that is not JSON, makes `ctx.progress()` throw `InvalidData` (`details.target` `"progress"`, `details.node`) inside the node. A node that catches it keeps running; one that does not fails the run with that error.
