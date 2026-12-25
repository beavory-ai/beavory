---
title: Parallel steps
description: "Run nodes at the same time and wait for all of them."
---

# Parallel steps

Steps that don't need each other's results can run together, which makes the whole run faster.

## Parallel nodes

An edge to an array of nodes runs them in the same step. An edge from an array, called a fan-in, waits for all of them:

```ts
import { append, END, Graph, last } from "@beavory/graph";
import { z } from "zod";

const PII = /\b\d{3}-\d{2}-\d{4}\b/;
const MAX_LENGTH = 2000;

const checks = new Graph({
  id: "checks",
  state: { text: last(z.string()), findings: append(z.string()), verdict: last(z.enum(["accept", "reject"]).optional()) },
})
  .node("checkPii", (s) => (PII.test(s.text) ? { findings: "pii" } : {}))
  .node("checkLength", (s) => (s.text.length > MAX_LENGTH ? { findings: "long" } : {}))
  .node("decide", (s) => ({ verdict: s.findings.length ? "reject" : "accept" }))
  .start(["checkPii", "checkLength"])
  .edge(["checkPii", "checkLength"], "decide")
  .edge("decide", END);

const outcome = await checks.run({ text: "Call me at 123-45-6789" });
```

### Output structure

```ts
// outcome.state → { text: "Call me at 123-45-6789", findings: ["pii"], verdict: "reject" }
// step 0 ran ["checkPii", "checkLength"], step 1 ran ["decide"]
```

### Key points

- **Fan-out.** `.start([a, b])`, `.edge(x, [a, b])` or a route that returns `[a, b]` runs `a` and `b` in the same step. They read the same snapshot, so neither sees the other's update.
- **Fan-in.** `.edge([a, b], c)` runs `c` once both have finished, however many steps each branch takes. A fan-in needs at least two sources. A run that ends while a fan-in still waits for a source fails with `GraphJoinIncomplete`.
- **Shared fields.** Two nodes that write the same `last()` field in one step fail the run with `GraphStateConflict`. Use `append()` or `reduce()` for fields that parallel nodes share, as `findings` does.
- **Order.** Updates merge in the order the nodes were added, so `findings` has the same order on every run, however fast each check is.
- **One run per step.** If two nodes both lead to the same node, it runs once in the next step.
