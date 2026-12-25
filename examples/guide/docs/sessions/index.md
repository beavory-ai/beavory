---
title: Sessions overview
description: "One conversation that remembers its messages: a first chat, and how Session and Thread divide the work."
---

# Sessions overview

A `Session` is one conversation, such as a chat tab, a support ticket or a background job. You send it messages and it streams the answers back. Its history lives in a `Thread`, so the Agent sees what was said earlier, and with a storage plugin the conversation survives a restart.

A direct `agent.generate()` call forgets everything when it returns. A Session keeps the history for you, queues messages that arrive while the model is still answering, remembers which model to use, and holds paused work until someone answers it. Sessions come from a [Controller](../controller/index.md), which you set up once per Agent.

## Quickstart

Save this as `support-chat.ts`:

```ts
import { Agent, Controller, stream, text, type Session } from "@beavory/core";
import { OpenAIChat } from "@beavory/openai";

const agent = new Agent({
  id: "support",
  model: new OpenAIChat({ apiKey: process.env.OPENAI_API_KEY!, model: process.env.OPENAI_MODEL! }),
  instructions: "You are a friendly support agent for an online store.",
});
const controller = new Controller({ id: "support-app", agent });

// Send one message and wait until its answer has ended.
async function ask(session: Session, message: string): Promise<void> {
  const ended = new Promise<void>((resolve, reject) => {
    const off = session.subscribe(event => {
      if (event.type === stream.end) {
        off();
        if (event.payload.status === "completed") resolve();
        else reject(new Error(event.payload.error?.message ?? event.payload.status));
      }
      if (event.type === stream.error) {
        off();
        reject(new Error(event.payload.error.message));
      }
    });
  });
  await session.followUp(message);
  await ended;
  process.stdout.write("\n");
}

try {
  await controller.initialize();
  const session = await controller.createSession({
    threadId: "ticket-1042",
    scope: { userId: "customer-7" },
  });
  session.subscribe(text.delta, event => process.stdout.write(event.payload.delta));

  await ask(session, "Hi, I'm Alex. My order 42 hasn't arrived yet.");
  await ask(session, "Which order was I asking about?");

  const history = await session.thread.getHistory();
  console.log(history.items.map(message => message.role)); // ["user", "assistant", "user", "assistant"]
} finally {
  await controller.dispose();
}
```

Run it with `node --env-file=.env support-chat.ts`. The second answer names order 42, because both messages go to the Thread `ticket-1042` and the model receives the whole Thread each time.

Here is what happens:

1. `createSession({ threadId, scope })` stores a Session, creates the Thread `ticket-1042` and selects it. `scope` tags both with the customer, so this Session can only ever see that customer's Threads.
2. `session.subscribe(text.delta, ...)` prints each piece of text as it streams. A Session delivers every event of its executions to its subscribers, plus its own events such as `session.input.queued`.
3. `followUp()` appends your message to a queue and resolves with a receipt, `{ streamId, threadId }`, as soon as it is queued. It does not wait for the model.
4. The Session starts an execution for the queued message. The model answers, Beavory saves the new messages to the Thread, and `stream.end` arrives with `status: "completed"`.
5. `getHistory()` reads the Thread back from storage: two questions and two answers.

`stream.end` arrives for every answer that ends, including failed (`status: "failed"`, with `error`), stopped by a [limit](../agents/limits.md) (`"stopped"`) and cancelled ones (`"cancelled"`). `stream.error` only arrives when Beavory could not record the outcome, for example when the database is down. `ask()` treats anything but `"completed"` as an error.

## When to use a Session

Use a Session for anything a person or a job continues over time.

| You need | Use |
| --- | --- |
| One prompt and one answer, or you store the history yourself | `agent.generate()` directly. See [Agents](../agents/index.md) and [Continue a conversation](../agents/messages.md#continue-a-conversation). |
| A conversation that remembers earlier messages: a chat tab, a support ticket, a background task | One Session per conversation |
| Several conversations at the same time | One Session each, all from one Controller. A Session runs one answer at a time. |
| A "new chat" button, or a list of past chats in one view | One Session that creates and switches between several Threads |
| Fixed steps you decide in code, such as research, then summarize, then wait for approval | A [Graph](../graph/index.md) |

## Session and Thread

The two objects split the work:

| Object | Holds | Lives |
| --- | --- | --- |
| `Session` | The selected Thread and model, the input queue, your subscribers and the latest state snapshot | The Session record (scope, metadata, selected Thread and model) is stored. The queue and subscribers are in the memory of the process that holds the handle. |
| `Thread` | The messages, checkpoints and execution records of one conversation | Entirely in storage |

A Session continues one Thread at a time, its **selected** Thread. It can create, switch to and fork others, so one Session can back a whole chat sidebar. Changing the selection is saved, so a restored Session comes back on the Thread it had selected.

A Thread does not belong to a Session. Any Session in the same scope can open it with `session.thread.switch(id)`. Avoid having two live Sessions send input to the same Thread at once. Each Session has its own queue and does not know about the other's work, so input from the second Session that starts while the first is answering fails with `stream.error` and `ThreadBusy` (or `OwnerActive` when both start at the same moment). See [Ownership and leases](../storage/leases.md#ownership-and-leases).

You get `Thread` handles from `session.thread.create()`, `switch()`, `get()` and `fork()`. A handle reads; it does not change anything. Renaming, forking and deleting go through `session.thread`.

## Choosing between a Session, a direct call and a Graph

All three run the same Agent. They differ in who keeps the history and who decides what happens next:

| | `agent.generate()` | Session | [Graph](../graph/index.md) |
| --- | --- | --- | --- |
| Who keeps the history | You, by passing earlier messages | The Session's Thread | The graph's state object |
| Who decides the next step | The model, within one execution | The model; the user sends the next message | Your code: nodes and routes |
| Messages that arrive while busy | Start an unrelated execution | Queue in order | Not applicable |
| Needs a Controller | No | Yes | No; nodes call Agents |
| Survives a restart | No | With a storage plugin | With a graph store |
| Pause for a person | `agent.generate({ resume })` in the same process | `session.resume()`, from any process with storage | A node waits for input |
| Typical use | A script, a classifier, one request in a handler | A chat, a support ticket, a long-running task a user follows | Research, then summarize, then approve |

You can mix them: a Graph node can call `agent.generate()` on an Agent that also serves Sessions through its Controller.

## In this section

| Page | What it covers |
| --- | --- |
| [Send messages](messages.md) | Send text or images to a Session, with options for one message. |
| [Message queue](queue.md) | What happens to messages that arrive while the Agent is still answering. |
| [Stream answers](streaming.md) | Show the answers of a conversation as they are written, from events or from the Session's state. |
| [History and state](history-and-state.md) | Read a conversation from storage, or draw it from a live snapshot. |
| [Structured output](structured-output.md) | Get typed JSON from one message of a conversation. |
| [Signals](signals.md) | Give the answer that is being written new information. |
| [Threads](threads.md) | Start new conversations, switch between them and list them in one Session. |
| [Fork a conversation](fork.md) | Copy a conversation at any message and continue in another direction. |
| [Session model](models.md) | Switch the model of one conversation, and set its reasoning effort. |
| [Users and scopes](scopes.md) | Keep each user's conversations apart. |
| [Suspend and resume](suspend-and-resume.md) | Pause an answer to ask a person, and continue it later, even after a restart. |
| [Restore after a restart](restore.md) | Open a stored Session in a new process, and decide what to do with unfinished work. |
| [Errors and retries](errors-and-retries.md) | Show a failed answer, and retry it without sending the message again. |
| [Recover after a crash](recovery.md) | Continue the answer of a conversation after your process stopped. |
| [Stop and close](stop-and-close.md) | Cancel the current answer, or close a Session you no longer need. |

## Related

| Goal | Start here |
| --- | --- |
| Render answers as they stream, or from snapshots | [Streaming](../agents/streaming.md) |
| Write a tool that asks for approval | [Tools](../agents/tools/index.md) |
| Open a conversation after a restart, or continue one after a crash | [Restore after a restart](restore.md), [Recover after a crash](recovery.md) |
| Understand what is saved | [Storage overview](../storage/index.md) |
| Keep Sessions in a database | [Storage](../../integrations/storage.md) |
| Set up plugins and storage, serve many users | [Controller](../controller/index.md) |
| Hold a conversation from a browser over HTTP | [Server](../server/index.md#add-sessions-with-a-controller) and [Client](../client/index.md) |
| Read checkpoints and execution records of a Thread | [Thread reference](../../reference/thread.md) |

Every method and error is in the [Session reference](../../reference/session.md).
