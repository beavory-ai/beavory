---
title: Controller
description: Set up the runtime around an Agent. Add plugins and storage, create Sessions, and shut it down cleanly.
---

# Controller

A `Controller` is the runtime around one [Agent](agents.md). It starts plugins, chooses where state is stored, and creates the [Sessions](sessions-and-threads.md) that hold conversations. You need one when your agent must remember a conversation, run plugins, or keep its state across restarts.

These three objects tell one story:

- The **Controller** is set up once per Agent. It owns plugins and storage and lives as long as your process.
- A **Session** is one conversation, for example one chat tab or one job. You create it from the Controller.
- A **Thread** is that conversation's history. A Session selects one Thread at a time.

## Quickstart

Save this as `chat.ts`:

```ts
import { Agent, Controller, stream, text } from "@tessar/core";
import { OpenAIChat } from "@tessar/openai";

const agent = new Agent({
  id: "assistant",
  model: new OpenAIChat({
    apiKey: process.env.OPENAI_API_KEY!,
    model: process.env.OPENAI_MODEL!,
  }),
});
const controller = new Controller({ id: "my-app", agent });

try {
  await controller.initialize();
  const session = await controller.createSession({ threadId: "first-chat" });

  const done = new Promise<void>(resolve => {
    session.subscribe(event => {
      if (event.type === text.delta) process.stdout.write(event.payload.delta);
      if (event.type === stream.end || event.type === stream.error) resolve();
    });
  });
  await session.followUp("Say hello in five words.");
  await done;
} finally {
  await controller.dispose();
}
```

Run it with `node --env-file=.env chat.ts`. The answer streams to your terminal, then the process exits.

The constructor only checks its options. `initialize()` does the setup work, and every other method throws `ControllerNotReady` until it resolves. `followUp()` returns as soon as your message is queued, so wait for the `stream.end` event before you dispose.

## When do you need a Controller?

| You want to | Use |
| --- | --- |
| Run one prompt, or pass the history yourself | The Agent alone: `agent.generate()` or `agent.stream()`. No Controller needed. |
| Keep a conversation going, with history Tessar stores for you | A Controller and a [Session](sessions-and-threads.md). |
| Run plugins such as the logger, workspace tools or Code Mode | A Controller. Plugins attach to it, not to the Agent. |
| Keep conversations after a restart | A Controller with a storage plugin. |
| Serve Sessions over HTTP | A Controller registered on the [server](server/index.md) with `controllers: [...]`. |
| Run fixed steps in a set order | A [Graph](graph.md). Its nodes can still call Agents. |

Creating an Agent never creates a Controller, and neither does registering `agents` on the server. You create one when you need it.

Once an Agent belongs to a Controller, it stays there. Direct `agent.generate()` calls on that Agent then also use the Controller's plugins and storage, so initialize the Controller first.

## Add plugins

Pass plugins to the constructor. `initialize()` sets them up in array order.

```ts
import { Controller, session as sessionEvents, type Plugin } from "@tessar/core";

const audit: Plugin = {
  id: "audit",
  setup(tessar) {
    tessar.hook(sessionEvents.created, event => {
      console.log("session created:", event.sessionId);
    });
  },
};

const controller = new Controller({ id: "my-app", agent, plugins: [audit] });
await controller.initialize();
```

To change plugins while the Controller runs, use `controller.plugins.detach("audit")` and `controller.plugins.attach(audit)`. New executions see the change; executions already running keep the plugins they started with. Plugin IDs must be unique per Controller.

If a plugin's `setup()` throws, `initialize()` disposes the plugins already set up and rejects. See [Plugins and hooks](../plugins/plugins-and-hooks.md) for what a plugin can do.

## Keep state across restarts

Without a storage plugin the Controller keeps everything in memory, and it is gone when the process exits. Add one storage plugin to keep Sessions and Threads in a database:

```ts
import { Controller } from "@tessar/core";
import { LibsqlStoragePlugin } from "@tessar/libsql";
import Database from "libsql";

const database = new Database("./state.db");
const controller = new Controller({
  id: "my-app",
  agent,
  plugins: [new LibsqlStoragePlugin({ database })],
});
```

- A Controller has exactly one storage backend. It is fixed once `initialize()` resolves: you cannot add or detach it later.
- Your application owns the database connection. Close it after `controller.dispose()`.
- Tessar ships libSQL, PostgreSQL and MongoDB backends. [Storage](../integrations/storage.md) shows a Session surviving a restart. To write your own backend, see the [Storage reference](../reference/storage.md).

## Create, restore and list Sessions

```ts
const scope = { userId: "demo-user" };
const session = await controller.createSession({ threadId: "conversation-42", scope });

// Later, possibly after a restart with persistent storage:
const restored = await controller.getSession(session.id, { scope });
if (!restored) throw new Error("No such Session for this user");

const page = await controller.listSessions({ scope, limit: 20 });
console.log(page.items.map(record => record.id));
```

- `threadId` creates a Thread with that ID and selects it. Without it, create or select a Thread before the first `followUp()`.
- `getSession()` returns `null` when the Session does not exist or does not match `scope`. A restored Session never continues unfinished work by itself; see [State and checkpoints](state-and-checkpoints.md).
- `scope` filters stored data, for example by user. It is not authentication: your application decides who may use which scope.

What you do with a Session is covered in [Sessions and threads](sessions-and-threads.md).

## Shut down cleanly

Wrap your work in `try`/`finally` so `dispose()` always runs, as the quickstart does. `dispose()` closes every live Session, discards input still waiting in their queues, shuts down the Agent and then disposes the plugins.

A disposed Controller cannot start again, and its Agent cannot join another Controller. To start over in the same process, build a new Agent and a new Controller. Only one live Controller may use a given `id` at a time.

## Next

| Goal | Start here |
| --- | --- |
| Hold a conversation, switch threads and models | [Sessions and threads](sessions-and-threads.md) |
| Understand what is saved and resume after a restart | [State and checkpoints](state-and-checkpoints.md) |
| Store state in libSQL, PostgreSQL or MongoDB | [Storage](../integrations/storage.md) |
| Write a plugin | [Plugins and hooks](../plugins/plugins-and-hooks.md) |
| Test without a model provider | [Testing](../reference/testing.md) |

For every method and error, see the [Controller reference](../reference/controller.md).
