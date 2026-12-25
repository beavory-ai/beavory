---
title: Conditional routes
description: "Choose the next node from the state."
---

# Conditional routes

Many workflows split: a large refund needs a manager, a small one does not. A route makes that choice in your code.

## Write a route

Use a route when the next node depends on the state: an amount over a limit, a classifier's answer, a check that failed.

```ts
import { append, END, Graph, last } from "@beavory/graph";
import { z } from "zod";

const REVIEW_THRESHOLD = 100;
const AFTER_PRICE = ["review", "ship"] as const;

function afterPrice(s: Readonly<{ amount: number }>): (typeof AFTER_PRICE)[number] {
  return s.amount > REVIEW_THRESHOLD ? "review" : "ship";
}

const order = new Graph({ id: "order", state: { amount: last(z.number()), log: append(z.string()) } })
  .node("price", () => ({ log: "priced" }))
  .node("review", () => ({ log: "reviewed" }))
  .node("ship", () => ({ log: "shipped" }))
  .start("price")
  .edge("price", afterPrice, AFTER_PRICE)
  .edge("review", "ship")
  .edge("ship", END);

const large = await order.run({ amount: 250 });
const small = await order.run({ amount: 40 });
```

### Output structure

```ts
// large.state → { amount: 250, log: ["priced", "reviewed", "shipped"] }
// small.state → { amount: 40, log: ["priced", "shipped"] }
```

### Key points

- A route runs after its node's step, on the state with that step's updates merged.
- It returns one target, `END`, or an array of targets to run together in the next step. An empty array ends that branch.
- The target list is checked while the run executes. A route that returns a target outside it fails the run with `GraphUnknownNode`. `toMermaid()` and `npx @beavory/cli graph draw` draw each listed target as a dashed arrow.
- A node can have a fixed edge and a route at the same time; the next step runs the targets of both.
