---
title: Quick start
description: Go from an empty folder to a running agent that calls a tool, then stream its answer as it arrives.
---

# Quick start

This page takes you from an empty folder to an agent that answers a question by calling a tool you wrote. It takes about five minutes. You need Node.js 24.22.1 or newer and an OpenAI API key.

## 1. Set up the folder

```sh
mkdir my-agent && cd my-agent
npm init -y
npm pkg set type=module
npm install @tessar/core @tessar/openai zod
```

Create `.env` next to `package.json`:

```dotenv
OPENAI_API_KEY=your-api-key
OPENAI_MODEL=your-model-id
```

[Installation](installation.md) explains each step.

## 2. Write the agent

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

const agent = new Agent({
  id: "assistant",
  model: new OpenAIChat({
    apiKey: process.env.OPENAI_API_KEY!,
    model: process.env.OPENAI_MODEL!,
  }),
  instructions: "Be concise. Use tools for arithmetic.",
  tools: { add },
});

const result = await agent.generate("What is 27 + 15?");
for (const message of result.output) {
  for (const part of message.content) {
    if (part.type === "text") console.log(part.text);
  }
}
```

A **tool** is a function the model can ask to call. `inputSchema` tells the model which arguments to send and checks them before `execute` runs. `generate()` runs the whole loop: the model asks for `add`, Tessar runs it, sends `{ sum: 42 }` back, and the model writes its answer. `result.output` holds every message the run produced, including the tool call and its result; the loop prints only the text.

## 3. Run it

```sh
node --env-file=.env agent.ts
```

You should see an answer such as `27 + 15 = 42.`

## 4. Stream the answer

`generate()` waits for the end. To print text as the model writes it, replace the last six lines of `agent.ts` with:

```ts
import { stream, text } from "@tessar/core";

for await (const event of agent.stream("What is 27 + 15?")) {
  if (event.type === text.delta) process.stdout.write(event.payload.delta);
  if (event.type === stream.error) throw new Error(event.payload.error.message);
  if (event.type === stream.end && event.payload.error) {
    throw new Error(event.payload.error.message);
  }
}
```

`stream()` runs the same loop and yields an event for each step. `text.delta` carries the next piece of text. A failed run reports its error on `stream.end` or, if it could not run at all, as `stream.error`. Imports are hoisted, so the new `import` line works anywhere at the top level of the file.

## What to know next

Each `generate()` or `stream()` call starts with no memory of earlier calls. To continue a conversation, pass the earlier messages yourself or use a [Session](sessions-and-threads.md).

| Goal | Start here |
| --- | --- |
| Configure instructions, limits and models | [Agents](agents.md) |
| Validate results, handle tool errors, ask the user | [Tools](tools.md) |
| React to tool calls and render a UI | [Streaming](streaming.md) |
| Keep a conversation going | [Sessions and threads](sessions-and-threads.md) |
| Serve the agent over HTTP | [Server](server/index.md) |
| Look up `generate()` and `stream()` | [Reference: Agent](../reference/agent.md) |
