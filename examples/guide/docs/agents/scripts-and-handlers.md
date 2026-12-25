---
title: Scripts and request handlers
description: "Create one Agent and use it for every request of your own server."
---

# Scripts and request handlers

An Agent is an ordinary object, so you can call it from any code: a script, a job or a route of the web framework you already use.

## Use an Agent in scripts and request handlers

Create an Agent once, when your module loads, and reuse it for every call. Calls are independent, so one Agent can serve many requests at the same time:

```ts
// ask-handler.ts
import { Agent } from "@beavory/core";
import { OpenAIChat } from "@beavory/openai";

const HTTP_BAD_GATEWAY = 502;

const support = new Agent({
  id: "support",
  model: new OpenAIChat({ apiKey: process.env.OPENAI_API_KEY!, model: process.env.OPENAI_MODEL! }),
  instructions: "You answer questions about orders. Use get_order to check an order.",
  tools: { get_order: getOrder },
  limits: { maxTurns: 6 },
});

export async function handleAsk(request: Request): Promise<Response> {
  const { question } = (await request.json()) as { question: string };
  try {
    const result = await support.generate(question);
    if (result.status !== "completed") {
      console.error(result.status, result.error); // provider failures arrive here; keep details out of the response
      return Response.json({ error: `The agent ${result.status}.` }, { status: HTTP_BAD_GATEWAY });
    }
    return Response.json({ answer: answerText(result) });
  } catch (error) {
    console.error(error); // the execution could not start or be recorded
    return Response.json({ error: "The agent is unavailable." }, { status: HTTP_BAD_GATEWAY });
  }
}
```

- **One Agent per ID.** Only one live Agent with a given `id` can exist in a process; creating a second one throws `RegistrationConflict`. Creating the Agent inside the handler would fail on the second request.
- **Shut down with your server.** A script can end without it. A long-running server should call `await agent.shutdown()` when it stops: it cancels running executions and releases the ID.
- **Nothing is kept between calls.** Each call starts a new conversation. A standalone Agent stores no checkpoints while it runs and keeps nothing after the execution ends. Only an execution that waits for a person is kept: its state is stored in memory when it pauses, and stays until you answer or cancel it. To remember conversations, or to keep paused executions across a restart, use a [Controller with Sessions and storage](../controller/index.md).
- **Limit each request.** A confused model can take many turns, as the `limits` above guard against. To stop work when the client gives up, [cancel the execution](cancel.md#cancel-an-execution).

To serve the Agent over HTTP without writing handlers, with streaming, Sessions and a typed client, use the [Server](../server/index.md).
