---
title: Use with an Agent
description: "Give the passages to an Agent through a tool or a plugin."
---

# Use with an Agent

Finding the passages is half of the work. The Agent has to read them before it answers, and you choose how they get there.

## Give the results to an Agent

### With a tool

Wrap the search in a tool. The model decides when to search and what to search for, and can search again with other words if the first results do not help:

```ts
import { Agent } from "@beavory/core";
import { defineTool } from "@beavory/core/tool";
import { OpenAIChat } from "@beavory/openai";
import { z } from "zod";

const PASSAGES_PER_SEARCH = 5;

const searchHandbook = defineTool({
  name: "search_handbook",
  description: "Search the team handbook. Returns the most relevant passages with their source.",
  inputSchema: z.object({ query: z.string().describe("What to look for, in your own words") }),
  execute: async ({ query }) => {
    const results = await store.search(query, { topK: PASSAGES_PER_SEARCH });
    return results.map((result) => ({
      text: result.content.text,
      source: result.content.source?.uri ?? null,
      page: result.content.source?.page ?? null,
    }));
  },
});

const agent = new Agent({
  id: "handbook-assistant",
  model: new OpenAIChat({ apiKey: process.env.OPENAI_API_KEY!, model: process.env.OPENAI_MODEL! }),
  instructions: "Answer from the handbook. Search it before you answer, and say which source you used.",
  tools: { search_handbook: searchHandbook },
});
```

- Return only what the model needs: the text and where it came from. Scores, vectors and positions use up the model's context and do not help it answer.
- If the search throws, for example because the embedding request failed, the run goes on: the model gets `Tool failed: <message>` as the tool's result and can answer without it or try again.
- Keep the store open for as long as the Agent runs, and close it when your app shuts down.

### With a plugin hook

To add passages to every model call without waiting for the model to ask, a plugin can search in a `context.prepare` hook. The hook receives the model request and returns a changed copy. This one searches for the latest user message and adds the passages as an instruction section:

```ts
import { buildInstruction, context, type Plugin, type PluginContext } from "@beavory/core";
import type { VectorStore } from "@beavory/rag";

const PASSAGES = 3;

export class HandbookContextPlugin implements Plugin {
  readonly id = "handbook-context";

  constructor(private readonly store: VectorStore) {}

  setup(beavory: PluginContext): void {
    beavory.hook(context.prepare, async (event) => {
      const question = event.payload.messages.findLast((message) => message.role === "user");
      const query = question?.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n");
      if (!query) return event.payload;
      const results = await this.store.search(query, { topK: PASSAGES });
      return {
        ...event.payload,
        instructions: buildInstruction([
          ...event.payload.instructions.sections,
          {
            id: `${this.id}:passages`,
            order: 1000,
            content: "Handbook passages:\n\n" + results.map((result) => result.content.text).join("\n---\n"),
          },
        ]),
      };
    });
  }
}
```

The hook changes only what is sent to the model. The passages are not saved in the conversation, so each model call gets fresh ones. It runs before every model call, including the calls after a tool result, so it searches more than once per message when the Agent uses tools. Plugins need a [Controller](../controller/index.md); see [Plugins and hooks](../../plugins/plugins-and-hooks/index.md).

| | Tool | `context.prepare` hook |
| --- | --- | --- |
| Who decides to search | The model | Your code, before every model call |
| Query | Written by the model, can be refined | The user's latest message |
| Cost | A tool call when needed | A search, and an embedding request, per model call |
| Needs | An Agent | A Controller with the plugin |
| Good for | Assistants that answer some questions from documents | Bots that always answer from the documents |
