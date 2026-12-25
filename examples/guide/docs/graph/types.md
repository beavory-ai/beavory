---
title: Types from the graph
description: "Use a graph's input, state and outcome types in your own code."
---

# Types from the graph

You declare the state once, with Zod. TypeScript takes the other types from it.

## Read the types

Derive types from the graph value instead of writing type arguments:

| Type | Is |
| --- | --- |
| `GraphInput<typeof report>` | The run input: each field's schema input |
| `GraphState<typeof report>` | The state nodes read: each field's schema output |
| `GraphOutcome<typeof report>` | What `run()` resolves with, with typed `state` and `interrupts` |
| `GraphEvent<typeof report>` | A `stream()` event; `node.progress` narrows by `node` |
| `GraphInterruptOf<typeof report>` | One interrupt per registered interruption, narrowed by `definitionId` |
| `GraphAnswer<typeof report>` | One answer, with `value` typed by its interruption's `responseSchema` |

```ts
import type { GraphOutcome } from "@beavory/graph";
import { report } from "./graph.js";

export function summaryOf(outcome: GraphOutcome<typeof report>): string {
  return outcome.status === "completed" ? (outcome.state.summary ?? "") : "";
}
```
