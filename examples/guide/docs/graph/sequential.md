---
title: Sequential steps
description: "Run one node after another."
---

# Sequential steps

The simplest graph is a line: load the ticket, write the reply, save it.

## Sequential nodes

Use a fixed edge, `.edge(from, to)`, when one node always runs after another.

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

### Output structure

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

### Key points

- `split` reads the trimmed text because the update of step 0 merged before step 1 started.
- `text` needs no `!`: `last(z.string())` is required in the run input, so nodes read it as a `string`.
- Add a node with `.node()` before any edge that names it. Node names are checked by TypeScript, so a typo in an edge does not compile.
- Every node needs an outgoing edge, even if it is only `END`. A node without one rejects the call with `GraphInvalid` before anything runs.
