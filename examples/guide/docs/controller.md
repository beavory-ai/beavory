---
title: Controller
description: What a Controller is, a complete terminal chat that remembers the conversation, when you need a Controller instead of the Agent alone, how to add plugins and storage and serve many users, and where to go next.
---

# Controller

A `Controller` is the runtime around one [Agent](agents.md). It starts your plugins, chooses where state is stored and creates **Sessions**: conversations whose history Tessar keeps for you. Use one when your agent must remember what was said, run plugins, or keep its state across restarts.

You set up one Controller per Agent and keep it for the life of your process. Each Session you create from it is one conversation, such as a chat tab or a job, and its history lives in a **Thread**.

## Quickstart

This terminal chat remembers everything you told it until you type `exit`:

```ts
// chat.ts
import { createInterface } from "node:readline/promises";
import { Agent, Controller, stream, text } from "@tessar/core";
import { OpenAIChat } from "@tessar/openai";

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
    if (event.type === stream.end || event.type === stream.error) answered();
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

Run it with `node --env-file=.env chat.ts`, tell it your name, then ask for it back.

- The constructor only checks its options. `initialize()` does the setup work, and every other method throws `ControllerNotReady` until it resolves. `dispose()` in `finally` closes the Sessions, shuts down the Agent and disposes the plugins.
- `threadId` creates a Thread with that ID and selects it, so every message continues the same history.
- `followUp()` resolves as soon as your message is queued, not when the model answers. The answer arrives as events on `session.subscribe()`, so wait for `stream.end` before you ask again or dispose.
- Without a storage plugin, everything lives in memory and is gone when the process exits.

## When you need a Controller

Use a Controller when Tessar should hold state for you: conversations, plugins or storage.

| You need | Use |
| --- | --- |
| One prompt, or you pass the history yourself | The [Agent](agents.md) alone: `generate()` or `stream()` |
| A conversation that remembers earlier messages | A Controller and a [Session](sessions-and-threads.md), as above |
| Plugins such as the logger, workspace tools or Code Mode | A Controller: plugins attach to it, not to the Agent |
| Conversations that survive a restart | A Controller with a storage plugin |
| Sessions over HTTP | A Controller registered on the [server](server/index.md) with `controllers: [...]` |
| Fixed steps in an order you decide | A [Graph](graph.md) whose steps call Agents |

Creating an Agent, or registering `agents` on the server, never creates a Controller. Once an Agent belongs to a Controller it stays there, and direct `agent.generate()` calls on it also use the Controller's plugins and storage, so initialize the Controller first.

## Add plugins

Pass plugins to the constructor; `initialize()` sets them up in array order. One of them may be a storage plugin, which keeps Sessions and Threads in a database:

```ts
import { LoggerPlugin } from "@tessar/logger";
import { LibsqlStoragePlugin } from "@tessar/libsql";
import Database from "libsql";

const database = new Database("./state.db");
const app = new Controller({
  id: "support-app",
  agent: supportAgent,
  plugins: [new LoggerPlugin(), new LibsqlStoragePlugin({ database })],
});
```

- A Controller has exactly one storage backend, fixed once `initialize()` resolves. Your application owns the database connection: close it after `controller.dispose()`.
- Other plugins can be attached and detached while the Controller runs with `controller.plugins.attach(plugin)` and `controller.plugins.detach(id)`. New executions see the change; running ones keep the plugins they started with. See [Reference: plugins.attach()](../reference/controller.md#pluginsattach).
- [Storage](../integrations/storage.md) shows a Session surviving a restart with libSQL, PostgreSQL or MongoDB.

## Serve many users

One Controller serves every conversation of its Agent. Give each user's Sessions a `scope`:

```ts
const scope = { userId: "user-17" };
const chat = await app.createSession({ threadId: "ticket-4821", scope });

// Later, for example after a restart with storage:
const restored = await app.getSession(chat.id, { scope });
const recent = await app.listSessions({ scope, limit: 20 });
```

- `getSession()` returns `null` when the Session does not exist or does not match `scope`. A restored Session never continues unfinished work by itself; see [State and checkpoints](state-and-checkpoints.md).
- `scope` filters stored data. It is not authentication: your application decides who may use which scope.
- A Session runs one answer at a time, so give each concurrent conversation its own Session. [Sessions and threads](sessions-and-threads.md) covers what you do with one.

## Expand your Controller

| Goal | Start here |
| --- | --- |
| Hold a conversation, switch threads and models | [Sessions and threads](sessions-and-threads.md) |
| Understand what is saved and resume after a restart | [State and checkpoints](state-and-checkpoints.md) |
| Store state in libSQL, PostgreSQL or MongoDB, or write your own backend | [Storage](../integrations/storage.md) and [Reference: Storage](../reference/storage.md) |
| Write a plugin, or attach one at runtime | [Plugins and hooks](../plugins/plugins-and-hooks.md) |
| Serve Sessions over HTTP | [Server](server/index.md) |
| Know what `dispose()` does and when an ID can be reused | [Reference: dispose()](../reference/controller.md#dispose) |
| Test without a model provider | [Reference: Testing](../reference/testing.md) |

Every method and error is in the [Controller reference](../reference/controller.md).
