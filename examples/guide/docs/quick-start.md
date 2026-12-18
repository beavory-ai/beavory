---
title: Quick start
description: Build a runnable agent with one tool, then call it with generate and stream.
---

# Quick start

This page builds an agent with one tool. Complete the [installation](installation.md) first.

## Create an agent

Save this as `agent.ts`:

```ts
import { Agent } from "@tessar/core";
import { createTool } from "@tessar/core/tool";
import { OpenAIChat } from "@tessar/openai";
import { z } from "zod";

const add = createTool({
  name: "add",
  description: "Add two numbers.",
  inputSchema: z.object({ a: z.number(), b: z.number() }),
  execute: ({ a, b }) => ({ sum: a + b }),
});

export const agent = new Agent({
  id: "assistant",
  model: new OpenAIChat({
    apiKey: process.env.OPENAI_API_KEY!,
    model: process.env.OPENAI_MODEL!,
  }),
  instructions: "Be concise and helpful. Use tools for arithmetic.",
  tools: { add },
});
```

A tool returns text, JSON or a `ToolMessage`. Tessar binds the result to the model's tool call for you.

## Generate a result

`generate()` runs the agent until it completes or suspends. One run can include several model requests and tool calls. Add this to the end of `agent.ts`:

```ts
const result = await agent.generate("Use add to calculate 27 + 15.");
for (const message of result.output) {
  for (const part of message.content) {
    if (part.type === "text") console.log(part.text);
  }
}
```

Run it:

```sh
node --env-file=.env agent.ts
```

## Stream events

Use `stream()` to handle events as they arrive. Add this to the end of `agent.ts`:

```ts
import { stream, text } from "@tessar/core";

for await (const event of agent.stream("Explain what a tool is, briefly.")) {
  if (event.type === text.delta) process.stdout.write(event.payload.delta);
  if (event.type === stream.error) throw Error(event.payload.error.message);
  if (event.type === stream.end && event.payload.error) {
    throw Error(event.payload.error.message);
  }
}
```

Separate direct calls have independent context. To keep a conversation, use a Session, or pass the messages each call should see.

## Next steps

- Read the [introduction](index.md) for how Agent, Controller and Session fit together.
- Return to the [guide index](../README.md).
