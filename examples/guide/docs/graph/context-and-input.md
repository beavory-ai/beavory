---
title: Input and run context
description: "Check a run's input, and pass data to nodes that is not part of the state."
---

# Input and run context

The state is what the workflow is about. A database client, a user ID or a tenant is something its nodes need to do their work, and goes in the context.

## Validate input

The field schemas compose one strict object schema, which is the run input's schema. You write no separate input schema:

```ts
import { append, END, Graph, last } from "@beavory/graph";
import { z } from "zod";

const ticket = new Graph({
  id: "ticket",
  state: {
    subject: last(z.string().min(1)),
    priority: last(z.number().int().min(1).max(3).default(2)),
    labels: append(z.string()),
  },
})
  .node("triage", () => ({}))
  .start("triage")
  .edge("triage", END);

const outcome = await ticket.run({ subject: "Login fails" });
// outcome.state → { subject: "Login fails", priority: 2, labels: [] }
```

- **Rejected input** rejects the call with `InvalidData` (`details.target` `"input"`) before anything runs. `{}` fails with the issue `subject: expected string`, and `{ subject: "x", labels: "bug" }` with `labels: expected array`, because an `append()` field's input is an array. A field the state does not have, or a required field set to `undefined`, is rejected too.
- **The schema's output is the input,** so defaults and transforms apply, as `priority` shows. Nodes read the output types.
- **`GraphInput<typeof ticket>`** is the input type callers pass: `{ subject: string; priority?: number; labels?: string[] }`.
- **`describe().inputJsonSchema`** is the composed schema's input side as JSON Schema, which the server and CLI use. A schema JSON Schema cannot represent, such as `z.date()`, throws `InvalidConfiguration` when you create the graph.

## Pass run context

Context is per-run data that is not state: the tenant, the user's plan, a request ID. Declare its schema with `contextSchema` and pass it with the `context` option; nodes read the parsed value as `ctx.context`:

```ts
import { END, Graph, last } from "@beavory/graph";
import { z } from "zod";

const tickets = new Graph({
  id: "tickets",
  state: { subject: last(z.string()), queue: last(z.string().optional()) },
  contextSchema: z.object({ tenantId: z.string(), plan: z.enum(["free", "pro"]).default("free") }),
})
  .node("assign", (s, ctx) => ({ queue: ctx.context.plan === "pro" ? `${ctx.context.tenantId}:priority` : "shared" }))
  .start("assign")
  .edge("assign", END);

const outcome = await tickets.run({ subject: "Login fails" }, { context: { tenantId: "acme", plan: "pro" } });
// outcome.state.queue → "acme:priority"
```

- **Required when the schema needs it.** On a new run, leaving out `context` is a type error when the schema's input has a required key, as on an Agent. A resume can leave it out: it keeps the checkpoint's.
- **Parsed when the call starts.** A context the schema rejects rejects the call with `InvalidData` (`details.target` `"context"`). The schema's output must be a JSON object.
- **No schema, no context.** Without a `contextSchema`, `ctx.context` is `null`, and passing `context` rejects with `InvalidConfiguration`. An Agent without a `contextSchema` accepts any JSON object as context; a graph does not.
- **Kept with the run.** The checkpoint and a stored run keep the parsed context. A resume without `context` runs with the checkpoint's; a resume with one runs with the new context, which replaces the stored run's.
- **`describe().contextJsonSchema`** is the schema's input side as JSON Schema, or `null`.
