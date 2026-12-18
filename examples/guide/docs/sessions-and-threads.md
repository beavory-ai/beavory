---
title: Sessions and threads
description: What a Session and a Thread are, a complete support chat that remembers earlier messages, when to use a Session instead of a direct call or a Graph, and where to go next.
---

# Sessions and threads

A `Session` is one conversation, such as a chat tab, a support ticket or a background job. You send it messages and it streams the answers back. Its history lives in a `Thread`, so the Agent remembers what was said earlier, even after a restart when you add storage.

Sessions come from a [Controller](controller.md), which you set up once per Agent. A direct `agent.generate()` call forgets everything when it returns; a Session keeps the history, queues messages that arrive while the model is still answering, and remembers which model to use.

## Quickstart

Save this as `support-chat.ts`:

```ts
import { Agent, Controller, stream, text } from "@tessar/core";
import { OpenAIChat } from "@tessar/openai";

const agent = new Agent({
  id: "support",
  model: new OpenAIChat({ apiKey: process.env.OPENAI_API_KEY!, model: process.env.OPENAI_MODEL! }),
  instructions: "You are a friendly support agent for an online store.",
});
const controller = new Controller({ id: "support-app", agent });

try {
  await controller.initialize();
  const session = await controller.createSession({
    threadId: "ticket-1042",
    scope: { userId: "customer-7" },
  });

  let answers = 0;
  const done = new Promise<void>(resolve => {
    session.subscribe(event => {
      if (event.type === text.delta) process.stdout.write(event.payload.delta);
      if (event.type === stream.end && ++answers === 2) resolve();
      if (event.type === stream.error && event.payload.target !== "consumer") {
        console.error(event.payload.error.message);
        resolve(); // input queued behind a failed answer is discarded
      }
    });
  });

  await session.followUp("Hi, I'm Alex. My order 42 hasn't arrived yet.");
  await session.followUp("Which order was I asking about?");
  await done;
} finally {
  await controller.dispose();
}
```

Run it with `node --env-file=.env support-chat.ts`. The second answer knows your order number, because both messages go to the Thread `ticket-1042`.

- `followUp()` resolves as soon as the input is queued, not when the model answers. Read the answer from the events you get with `session.subscribe()`; see [Streaming](streaming.md).
- The second message is sent before the first answer ends. It waits in the Session's queue and starts afterwards. If an answer fails, stops or is cancelled, input still waiting behind it is discarded.
- `scope` filters stored data, here by customer: a Session only sees Threads in its scope. It is not authentication; your application decides who may use which scope.

## When to use a Session

Use a Session for anything a person or a job continues over time.

| You need | Use |
| --- | --- |
| One prompt and one answer, or you store the history yourself | `agent.generate()` directly. See [Agents](agents.md) and [Continue a conversation](executions.md#continue-a-conversation). |
| A conversation that remembers earlier messages: a chat tab, a support ticket, a background task | One Session per conversation |
| Several conversations at the same time | One Session each, sharing one Controller. A Session runs one answer at a time. |
| A "new chat" button in the same view | One Session with several Threads, below |
| Fixed steps you decide in code, such as research, then summarize, then wait for approval | A [Graph](graph.md) |

## Start, switch and fork threads

A Session continues one Thread at a time. Create another to start fresh, switch back to an earlier one, or fork one to try another direction:

```ts
await session.thread.create({ title: "Billing question" }); // creates and selects it
await session.thread.switch("ticket-1042");                 // back to the earlier one

const history = await session.thread.getHistory({ limit: 20 });
console.log(history.items.length);

const copy = await session.thread.fork({ id: "ticket-1042-what-if" }); // not selected
```

- Create and switch need an idle Session: wait for the current answer, or call `session.abort()`, first.
- Thread operations run one at a time. Await each one before you call `followUp()`; input sent while one is pending throws `SessionBusy`.
- `fork()` copies a Thread without changing the original, and does not select the copy. [State and checkpoints](state-and-checkpoints.md#fork-a-conversation) explains what it copies.

## Expand your Sessions

| Goal | Start here |
| --- | --- |
| Render answers as they stream, or from state snapshots | [Streaming](streaming.md) |
| Answer a tool that asks a person, with `session.resume()` | [Tools: ask the user before continuing](tools.md#ask-the-user-before-continuing) |
| Stop an answer, or close a Session | [Session reference: `abort()`](../reference/session.md#abort) and [`dispose()`](../reference/session.md#dispose) |
| Switch the model or effort level for the next messages | [Session reference: model](../reference/session.md#model) |
| Keep Sessions in a database and restore them after a restart | [Storage](../integrations/storage.md) and [Controller: serve many users](controller.md#serve-many-users) |
| Resume a paused or interrupted answer after a restart | [State and checkpoints](state-and-checkpoints.md) |
| List, rename, delete or read old Threads | [Session reference: thread](../reference/session.md#thread) and [Thread reference](../reference/thread.md) |
| Hold a conversation from a browser over HTTP | [Serve agents over HTTP](server/index.md#add-sessions-with-a-controller) and [Client](client.md#hold-a-conversation) |

Every method and error is in the [Session reference](../reference/session.md).
