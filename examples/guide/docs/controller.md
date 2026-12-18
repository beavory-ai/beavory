---
title: Controller
description: The Controller owns one Agent, its plugins, the storage backend and its Sessions. Set it up, attach plugins, choose storage and shut it down.
---

# Controller

A `Controller` is the runtime around one Agent. It owns the Agent for life, sets up plugins, selects the storage backend and creates the [Sessions](sessions-and-threads.md) that hold conversations.

| The Controller owns | What that means |
| --- | --- |
| One Agent | Bound when the Controller is built. Another Controller cannot take it. |
| Plugins | Set up by `initialize()`, attached and detached later, disposed by `dispose()`. |
| The storage backend | In memory unless a storage plugin registers one. |
| Sessions | Created, restored and listed through the Controller. |

## Why it exists

An Agent runs on its own: `agent.generate()` needs no setup and remembers nothing. A conversation needs more: storage for history, plugins that run on every execution, and Sessions that queue input. These have a lifecycle of their own. They must start before the first Session and stop after the last one.

The Controller holds that lifecycle in one place. The Agent stays a plain loop, and you decide when the runtime around it starts and stops.

Registering an Agent never creates a Controller or a Session. That includes registering `agents` on a `@tessar/server` `Tessar` instance. You create them when you need them.

## Create and initialize one

```ts
import { Agent, Controller } from "@tessar/core";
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
  const session = await controller.createSession({ scope: { userId: "demo-user" } });
  await session.thread.create({ title: "First chat" });
  await session.followUp("Hello");
  // Wait for the stream.end event before disposing; see Sessions and threads.
} finally {
  await controller.dispose();
}
```

The constructor only checks and reserves. It does no I/O. `initialize()` does the setup work.

## Lifecycle

| Step | Call | What happens |
| --- | --- | --- |
| Build | `new Controller({ id, agent, plugins })` | Reserves the ID and binds the Agent. |
| Start | `await controller.initialize()` | Sets up plugins in order, selects the storage backend, then emits `ready`. |
| Check | `controller.isReady()` | `true` between a successful `initialize()` and the start of `dispose()`. |
| Stop | `await controller.dispose()` | Closes live Sessions, shuts down the Agent, emits `shutdown`, then disposes plugins and the default backend. |

- Call `initialize()` once. Calling it again returns the same promise.
- Before `initialize()` resolves, every other method except `isReady()` and `dispose()` throws `ControllerNotReady`. After `dispose()` starts, they throw `Disposed`.
- If a plugin's setup fails, `initialize()` disposes the plugins already set up and rejects.
- `dispose()` discards input still queued in Sessions and emits `session.closed` for each one. Calling it again returns the same promise.
- A disposed Controller cannot start again. Build a new one with a new Agent: the old Agent stays bound to the old Controller.

Use `try`/`finally` so `dispose()` runs even when setup or a request fails.

## Plugins

Pass plugins to the constructor. `initialize()` sets them up in array order.

```ts
import { Controller, session as sessionEvents, type Plugin } from "@tessar/core";

const audit: Plugin = {
  id: "audit",
  setup(tessar) {
    tessar.hook(sessionEvents.created, event => {
      console.log("session", event.sessionId);
    });
  },
};

const controller = new Controller({ id: "my-app", agent, plugins: [audit] });
await controller.initialize();
```

Change plugins on a ready Controller with `plugins.attach()` and `plugins.detach()`:

```ts
await controller.plugins.detach("audit"); // dispose it
await controller.plugins.attach(audit);   // set it up again
```

- Plugin IDs are unique per Controller. Attaching a second plugin with the same ID throws `RegistrationConflict`.
- New executions see the change. Executions already running keep the plugins they started with.
- The storage backend is fixed after `initialize()`. Registering a backend later, or detaching the plugin that registered it, throws `InvalidTransition`.

What a plugin can register is listed in [Plugin](../reference/plugin.md). Hooks are explained in [plugins and hooks](../plugins/plugins-and-hooks.md).

## Storage

Without a storage plugin the Controller uses an in-memory backend. It is fast and needs no setup, but everything is gone when the process exits. `dispose()` closes it.

To keep Sessions and Threads across restarts, add one storage plugin before `initialize()`:

```ts
import { LibsqlStoragePlugin } from "@tessar/libsql";
import Database from "libsql";

const controller = new Controller({
  id: "my-app",
  agent,
  plugins: [new LibsqlStoragePlugin({ database: new Database("./state.db") })],
});
```

- A Controller has exactly one backend. A second storage registration throws `RegistrationConflict`.
- The plugin owns its backend. `dispose()` disposes the plugin, which closes the backend.
- Tessar ships libSQL, PostgreSQL and MongoDB backends. See [storage](../integrations/storage.md). To write your own, implement `StorageBackend`; see [Storage](../reference/storage.md).

## Sessions

The Controller creates, restores and lists Sessions for its Agent.

```ts
const session = await controller.createSession({
  threadId: "conversation-42",
  scope: { userId: "demo-user" },
});

// Later, maybe after a restart with persistent storage:
const restored = await controller.getSession(session.id, { scope: { userId: "demo-user" } });

const page = await controller.listSessions({ scope: { userId: "demo-user" }, limit: 20 });
console.log(page.items.map(record => record.id), page.nextCursor);
```

- `createSession()` stores a new Session. `threadId` creates a Thread with that ID and selects it. Without it, select or create a Thread before the first `followUp()`.
- `getSession()` returns `null` when the Session does not exist or does not match `scope`. A restored Session never resumes unfinished work by itself.
- `listSessions()` returns stored records, not live handles. Pass a `cursor` to read the next page.
- `scope` filters stored state. It is not authentication or authorization: your application decides who may use which scope.

What a Session does after that is covered in [Sessions and threads](sessions-and-threads.md).

## Ownership rules

- **One Agent per Controller, for life.** Building a second Controller with the same Agent throws `AgentAlreadyBound`, even after the first is disposed.
- **One live Controller per ID.** A second Controller with the same `id` in one process throws `RegistrationConflict` until the first is disposed.
- **One Agent, many Sessions.** Use one Session per conversation, tab or job. Each Session runs one foreground execution at a time.
- **No hidden runtime.** Registering an Agent, on its own or on a server, never creates a Controller or a Session. Delegation and subagents are plugin behavior: a plugin that registers another Agent with `tessar.agent.register()` decides how it runs.

## Next

- [Sessions and threads](sessions-and-threads.md) cover input, Threads and models inside one Session.
- [Plugins and hooks](../plugins/plugins-and-hooks.md) explain how plugins change an execution.
- [Storage](../integrations/storage.md) shows a Session surviving a restart.
- The [Controller reference](../reference/controller.md) lists every method and error.
