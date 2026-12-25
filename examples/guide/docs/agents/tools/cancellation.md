---
title: Cancel a tool
description: "Stop a tool's own work when its run is cancelled."
---

# Cancel a tool

Cancelling a run stops Beavory from waiting for your tool, but only your code can stop the work inside it.

## Stop work when the execution is cancelled

`context.signal` is an `AbortSignal` that fires when the execution is cancelled. Pass it to every request your tool makes:

```ts
const fetchReviews = defineTool({
  name: "fetch_reviews",
  description: "Fetch the latest reviews of a product.",
  inputSchema: z.object({ sku: z.string() }),
  execute: async ({ sku }, { signal }) => {
    const response = await fetch(`https://reviews.example.com/products/${sku}`, { signal });
    return (await response.json()) as { rating: number; text: string }[];
  },
});
```

When the execution is cancelled while your tool runs, Beavory stops waiting for it at once and records the call as `"interrupted"`. It can't stop your code: a function that ignores the signal keeps running in the background, and its writes still happen even though the execution has already ended. After `agent.abort()`, the model's history gets the result `Tool execution was interrupted. Its effects may already have been applied.`, so a later turn doesn't assume the call succeeded. For a long loop, call `signal.throwIfAborted()` between steps. [Cancel an execution](../cancel.md#cancel-an-execution) explains the ways to cancel and what each one returns.
