---
title: Controller overview
description: "What a Controller adds to an Agent: Sessions, plugins and storage."
---

# Controller overview

A `Controller` is the runtime around one [Agent](../agents/index.md). An Agent on its own runs an execution and forgets it. A Controller adds what a longer-lived application needs: it starts your plugins, picks the database where state is stored, and creates **Sessions**, conversations whose history Beavory keeps for you.

You build one Controller per Agent when your process starts and keep it until the process stops. Each Session you create from it is one conversation, such as a chat tab, a support ticket or a background job. A Session's history lives in a **Thread**. [Sessions](../sessions/index.md) covers what you do inside a conversation; this page covers the runtime that holds them.

## Quickstart

This terminal chat remembers everything you tell it until you type `exit`:

```ts
// chat.ts
import { createInterface } from "node:readline/promises";
import { Agent, Controller, stream, text } from "@beavory/core";
import { OpenAIChat } from "@beavory/openai";

const agent = new Agent({
  id: "assistant",
  model: new OpenAIChat({ apiKey: process.env.OPENAI_API_KEY!, model: process.env.OPENAI_MODEL! }),
  instructions: "You are a friendly assistant. Keep answers short.",
});
const controller = new Controller({ id: "terminal-chat", agent });
const terminal = createInterface({ input: process.stdin, output: process.stdout });

try {
  await controller.initialize();
  const session = await controller.createSession({ threadId: "terminal" });

  let answered = () => {};
  session.subscribe(event => {
    if (event.type === text.delta) process.stdout.write(event.payload.delta);
    if (event.type === stream.end) {
      if (event.payload.status !== "completed") console.error(`\n[${event.payload.status}]`, event.payload.error?.message ?? "");
      answered();
    }
    if (event.type === stream.error) {
      console.error("\n[error]", event.payload.error.message);
      answered();
    }
  });

  while (true) {
    const line = await terminal.question("\n> ");
    if (line === "exit") break;
    const done = new Promise<void>(resolve => (answered = resolve));
    await session.followUp(line);
    await done;
  }
} finally {
  terminal.close();
  await controller.dispose();
}
```

Run it with `node --env-file=.env chat.ts` in a project set up as in [Installation](../installation.md). Tell it your name, then ask for it back: the second answer knows it.

Here is what happens when it runs:

1. `new Controller()` checks its options, reserves the ID `terminal-chat` and binds the Agent. It does no I/O.
2. `initialize()` sets up plugins (none here) and, because no plugin registers a database, creates an in-memory storage backend.
3. `createSession({ threadId: "terminal" })` stores a new Session, creates a Thread with that ID and selects it. Every message you send goes to that Thread, so the model sees the whole conversation each time.
4. `followUp(line)` resolves as soon as your message is queued, not when the model answers, with a receipt `{ streamId, threadId }` that names the run the message will start. The answer arrives as events on `session.subscribe()`: `text.delta` for each piece of text, then `stream.end` with the final `status`. The loop waits for one of those before it asks for the next line.
5. `dispose()` in `finally` closes the Session, shuts down the Agent and disposes the plugins and the in-memory backend. Without storage, the conversation is gone when the process exits; [add a storage plugin](storage.md#choose-a-storage-backend) to keep it.

A failed answer, for example when the provider rejects the request, also ends with `stream.end`, with `status: "failed"` and the `error`. `stream.error` is reserved for failures Beavory could not record, such as a database outage. The quickstart handles both.

## When to use a Controller

Use a Controller when Beavory should hold state for you between calls: conversation history, plugins or storage. If each call stands alone, the Agent is enough.

| You need | Use |
| --- | --- |
| One prompt and one answer, or you pass the history yourself on every call | The [Agent](../agents/index.md) alone: `generate()` or `stream()`. No Controller. |
| A conversation that remembers earlier messages | A Controller and a [Session](../sessions/index.md), as above |
| Plugins such as the [logger](../../plugins/logger.md), [workspace tools](../../plugins/workspace-tools/index.md) or [Code Mode](../../plugins/code-mode/index.md) | A Controller. Plugins attach to the Controller, not to the Agent. |
| Conversations that survive a restart, or that pause for days waiting for approval | A Controller with a storage plugin. See [Sessions: suspend and resume](../sessions/suspend-and-resume.md). |
| Sessions over HTTP for a browser or another service | A Controller registered on the [server](../server/index.md#add-sessions-with-a-controller) with `controllers: [...]` |
| Fixed steps in an order you decide in code | A [Graph](../graph/index.md) whose steps call Agents |

## What a Controller owns

| The Controller owns | What that means for you |
| --- | --- |
| One Agent, for life | Bound in the constructor. No other Controller can take it, even after this one is disposed. |
| Plugins | Set up by `initialize()` in array order, attachable and detachable while it runs, disposed by `dispose()`. |
| One storage backend | In memory unless a storage plugin registers a database. Fixed once `initialize()` resolves. |
| Sessions | Created, restored and listed through the Controller. It closes the live ones when it is disposed. |

A Controller does not orchestrate. It never creates Sessions on its own, never runs a second Agent, and never retries or resumes work behind your back. Creating an Agent, or registering `agents` on the [server](../server/index.md), never creates a Controller either. Delegation to other Agents, such as subagents, is plugin behavior: a plugin registers its own Agent with `beavory.agent.register()` and decides how and when it runs. See [Reference: agent.register()](../../reference/plugin.md#agentregister).

## One Controller per Agent

The ownership rules are strict on purpose, so you always know which runtime an execution ran in:

- **One Controller per Agent, for life.** Building a second Controller with the same Agent instance throws `AgentAlreadyBound`, even after the first one is disposed. To run the same configuration in a fresh Controller, for example in tests, build a new Agent.
- **One live Controller per ID.** A second Controller with the same `id` in one process throws `RegistrationConflict` until the first is disposed. The same holds for Agent IDs.
- **One Agent per Controller.** For two Agents, such as a support Agent and a billing Agent, build two Controllers. Each has its own plugins and Sessions; they can share one database.
- **Stable IDs for storage.** Stored Sessions belong to an Agent `id`. Keep the Agent `id` stable across deploys, or `getSession()` throws `SessionAgentMismatch` for existing conversations.

## Choosing between an Agent and a Controller

Adding a Controller changes what Beavory does for you. Everything on the left still works on the right, because the Agent is the same object:

| Feature | Agent alone | Agent inside a Controller |
| --- | --- | --- |
| Setup | None | `initialize()` once, `dispose()` at the end |
| Conversation history | You pass earlier messages on each call | Sessions keep it in Threads |
| Messages that arrive while the model is answering | Start a second, unrelated execution | Wait in the Session's queue |
| Plugins (logger, workspace tools, Code Mode, your hooks) | Not available | Attached to the Controller |
| Storage | Private in-memory Thread per call, dropped afterwards | One backend for every Session, Thread and direct call |
| Pause for approval, resume days later | In the same process only, with `agent.generate({ resume })` | From any process, after a restart, with storage |
| Serve conversations over HTTP | Agent routes only | Agent, Session, Thread and record routes |

Start with the Agent alone. Add a Controller the moment you need any row in the right column.

## In this section

| Page | What it covers |
| --- | --- |
| [Start and shut down](lifecycle.md) | Initialize a Controller once, and dispose it when the process stops. |
| [Add plugins](plugins.md) | Register plugins on a Controller, and attach or detach them while it runs. |
| [Choose storage](storage.md) | Keep conversations in memory or in a database, and register schemas for your own records. |
| [Create and restore Sessions](sessions.md) | Create, restore and list the conversations of an Agent. |
| [Users and processes](users-and-processes.md) | Serve many users from one Controller, and run more than one process. |
| [Direct Agent calls](direct-calls.md) | Call an Agent that belongs to a Controller without a Session. |
| [Controller errors](errors.md) | The errors you get when a Controller is used in the wrong order, and how to fix them. |

## Related

| Goal | Start here |
| --- | --- |
| Hold a conversation, switch threads and models | [Sessions](../sessions/index.md) |
| Understand what is saved | [Storage overview](../storage/index.md) |
| Continue after a crash | [In a Session](../sessions/recovery.md), or [a direct Agent call](../agents/recovery.md) |
| Store state in libSQL, PostgreSQL or MongoDB | [Storage](../../integrations/storage.md) |
| Write your own storage backend | [Reference: Storage](../../reference/storage.md) |
| Write a plugin or hook | [Plugins and hooks](../../plugins/plugins-and-hooks/index.md) |
| Serve Sessions over HTTP | [Server](../server/index.md#add-sessions-with-a-controller) |
| Test without a model provider | [Reference: Testing](../../reference/testing.md) |

Every method and error is in the [Controller reference](../../reference/controller.md).
