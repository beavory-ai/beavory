---
title: Agents as tools
description: "Let one Agent hand a task to another Agent."
---

# Agents as tools

A specialist with its own instructions often does better than one Agent that does everything. The main Agent can call it like any other tool.

## Call another Agent from a tool

A tool can run a second Agent, for example a specialist with its own instructions and tools. Beavory has no special API for this; you call the other Agent inside `execute`:

```ts
const summarizer = new Agent({
  id: "summarizer",
  model,
  instructions: "Summarize product reviews in two sentences. Mention recurring complaints.",
});

const summarizeReviews = defineTool({
  name: "summarize_reviews",
  description: "Summarize the customer reviews of a product.",
  inputSchema: z.object({ sku: z.string() }),
  execute: async ({ sku }, { signal }) => {
    const reviews = await reviewStore.list(sku); // reviewStore is your data access
    const result = await summarizer.generate(reviews.join("\n\n"), { signal });
    if (result.status !== "completed") throw new Error(`The summary ${result.status}.`);
    return result.messages
      .flatMap((message) => message.content)
      .flatMap((part) => (part.type === "text" ? [part.text] : []))
      .join("");
  },
});
```

- Return the inner Agent's text. If you declare an `outputSchema`, parse the inner answer and retry inside `execute`; Beavory's check is the final guard, not a retry loop.
- Pass `signal` so cancelling the outer execution also cancels the inner one.
- The inner execution is separate: its events don't appear in the outer stream, and its token usage is not part of the outer `result.usage`. Read the inner `result.usage` if you need it.
