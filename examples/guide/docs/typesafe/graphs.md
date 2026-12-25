---
title: Use in a graph
description: "Let an answer choose the next step of a graph."
---

# Use in a graph

A typed answer fits a route well: the label decides which node runs next.

## Branch a graph on the answer

In a [graph](../graph/index.md), call TypeSafe in a node and store the answer in state. A route then reads it. The route stays synchronous, and the answer is visible in the step's update:

```ts
import { END, Graph, last } from "@beavory/graph";
import { TypeSafe, type Questions } from "@beavory/typesafe";
import { z } from "zod";

const typesafe = new TypeSafe({ model: "jev-latest" });
const MIN_CONFIDENCE = 0.8;

const ROUTING = {
  team: { type: "choice", criteria: { billing: "Payments and refunds", engineering: "Technical problems" } },
} satisfies Questions;

type Team = keyof typeof ROUTING.team.criteria;
const AFTER_CLASSIFY = ["billing", "engineering", "triage"] as const;

const state = {
  message: last(z.string()),
  team: last(z.enum(["billing", "engineering"]).optional()),
  confidence: last(z.number().optional()),
  handledBy: last(z.string().optional()),
};

function afterClassify(s: Readonly<{ team: Team | undefined; confidence: number | undefined }>): (typeof AFTER_CLASSIFY)[number] {
  return s.confidence! >= MIN_CONFIDENCE ? s.team! : "triage";
}

export const tickets = new Graph({ id: "tickets", state })
  .node("classify", async (s, ctx) => {
    const { answers } = await typesafe.generate({ state: { message: s.message }, questions: ROUTING }, { signal: ctx.signal });
    return { team: answers.team.choice, confidence: answers.team.confidence };
  })
  .node("billing", () => ({ handledBy: "billing queue" }))
  .node("engineering", () => ({ handledBy: "engineering queue" }))
  .node("triage", () => ({ handledBy: "a person" }))
  .start("classify")
  .edge("classify", afterClassify, AFTER_CLASSIFY)
  .edge("billing", END)
  .edge("engineering", END)
  .edge("triage", END);
```

Pass `ctx.signal`, so a cancelled run also cancels the TypeSafe call and its retries. If `generate()` throws, the node fails and the run fails with `GraphNodeFailed`; catch the error in the node and return `{ confidence: 0 }` if you prefer to send the ticket to triage.
