---
title: Controller
description: What a Controller owns, a terminal chat that remembers the conversation, its initialize and dispose lifecycle, plugins, storage backends, serving many users with scopes, direct Agent calls once attached, and the errors you get when you misuse it.
---

# Controller

A `Controller` is the runtime around one [Agent](agents.md). An Agent on its own runs an execution and forgets it. A Controller adds what a longer-lived application needs: it starts your plugins, picks the database where state is stored, and creates **Sessions**, conversations whose history Beavory keeps for you.

You build one Controller per Agent when your process starts and keep it until the process stops. Each Session you create from it is one conversation, such as a chat tab, a support ticket or a background job. A Session's history lives in a **Thread**. [Sessions and threads](sessions-and-threads.md) covers what you do inside a conversation; this page covers the runtime that holds them.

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

Run it with `node --env-file=.env chat.ts` in a project set up as in [Installation](installation.md). Tell it your name, then ask for it back: the second answer knows it.

Here is what happens when it runs:

1. `new Controller()` checks its options, reserves the ID `terminal-chat` and binds the Agent. It does no I/O.
2. `initialize()` sets up plugins (none here) and, because no plugin registers a database, creates an in-memory storage backend.
3. `createSession({ threadId: "terminal" })` stores a new Session, creates a Thread with that ID and selects it. Every message you send goes to that Thread, so the model sees the whole conversation each time.
4. `followUp(line)` resolves as soon as your message is queued, not when the model answers, with a receipt `{ streamId, threadId }` that names the run the message will start. The answer arrives as events on `session.subscribe()`: `text.delta` for each piece of text, then `stream.end` with the final `status`. The loop waits for one of those before it asks for the next line.
5. `dispose()` in `finally` closes the Session, shuts down the Agent and disposes the plugins and the in-memory backend. Without storage, the conversation is gone when the process exits; [add a storage plugin](#choose-a-storage-backend) to keep it.

A failed answer, for example when the provider rejects the request, also ends with `stream.end`, with `status: "failed"` and the `error`. `stream.error` is reserved for failures Beavory could not record, such as a database outage. The quickstart handles both.

## When to use a Controller

Use a Controller when Beavory should hold state for you between calls: conversation history, plugins or storage. If each call stands alone, the Agent is enough.

| You need | Use |
| --- | --- |
| One prompt and one answer, or you pass the history yourself on every call | The [Agent](agents.md) alone: `generate()` or `stream()`. No Controller. |
| A conversation that remembers earlier messages | A Controller and a [Session](sessions-and-threads.md), as above |
| Plugins such as the [logger](../plugins/logger.md), [workspace tools](../plugins/workspace-tools.md) or [Code Mode](../plugins/code-mode.md) | A Controller. Plugins attach to the Controller, not to the Agent. |
| Conversations that survive a restart, or that pause for days waiting for approval | A Controller with a storage plugin. See [State and checkpoints](state-and-checkpoints.md). |
| Sessions over HTTP for a browser or another service | A Controller registered on the [server](server/index.md#add-sessions-with-a-controller) with `controllers: [...]` |
| Fixed steps in an order you decide in code | A [Graph](graph.md) whose steps call Agents |

## What a Controller owns

| The Controller owns | What that means for you |
| --- | --- |
| One Agent, for life | Bound in the constructor. No other Controller can take it, even after this one is disposed. |
| Plugins | Set up by `initialize()` in array order, attachable and detachable while it runs, disposed by `dispose()`. |
| One storage backend | In memory unless a storage plugin registers a database. Fixed once `initialize()` resolves. |
| Sessions | Created, restored and listed through the Controller. It closes the live ones when it is disposed. |

A Controller does not orchestrate. It never creates Sessions on its own, never runs a second Agent, and never retries or resumes work behind your back. Creating an Agent, or registering `agents` on the [server](server/index.md), never creates a Controller either. Delegation to other Agents, such as subagents, is plugin behavior: a plugin registers its own Agent with `beavory.agent.register()` and decides how and when it runs. See [Reference: agent.register()](../reference/plugin.md#agentregister).

## Initialize and shut down

The Controller has a short lifecycle with four steps:

| Step | Call | What happens |
| --- | --- | --- |
| Build | `new Controller({ id, agent, plugins, records })` | Checks the options, reserves the ID and binds the Agent. No I/O. |
| Start | `await controller.initialize()` | Sets up plugins in order, selects the storage backend, then emits the `ready` event. |
| Check | `controller.isReady()` | `true` from a successful `initialize()` until `dispose()` starts. |
| Stop | `await controller.dispose()` | Closes live Sessions, shuts down the Agent, emits `shutdown`, then disposes plugins and the default backend. |

Some rules follow from this:

- **Nothing works before `initialize()` resolves.** Every method except `isReady()` and `dispose()` throws `ControllerNotReady` until then, and so do direct `agent.generate()` calls on the bound Agent. After `dispose()` starts, they throw `Disposed`.
- **`initialize()` runs once.** Calling it again returns the same promise, so two parts of your app can both await it safely.
- **A failed setup cleans up after itself.** If a plugin's `setup()` throws, `initialize()` disposes the plugins already set up and rejects with that error. The Controller cannot be initialized again; build a new Agent and a new Controller.
- **`dispose()` never rejects because of your work.** It closes every live Session (discarding input still waiting in their queues and emitting `session.closed`), then shuts down the Agent. Executions still running are aborted; executions paused for input stay pending in storage so you can resume them later. Errors from closing Sessions or from `shutdown` hooks are reported as diagnostics. Calling `dispose()` again returns the same promise. A tool or a hook of a running execution must not await `controller.dispose()`, because `dispose()` waits for that execution. A hook that runs while an abort cancels an execution that waits for an answer may.
- **A disposed Controller is finished.** It cannot start again, and its Agent cannot join another Controller. Its ID becomes free for a new Controller once `dispose()` resolves.

Wrap your work in `try`/`finally`, as the quickstart does, so `dispose()` runs even when setup or a request fails. In a server, call it from your shutdown handler. When you register the Controller on `@beavory/server`, the runtime initializes and disposes it for you.

If your application owns a database connection, close it after `dispose()` resolves, not before: disposing writes the final state of closed Sessions and aborted executions.

## Add plugins

Pass plugins to the constructor. `initialize()` runs each plugin's `setup()` in array order, so a plugin can rely on registrations made by the ones before it:

```ts
import { Agent, Controller, session as sessionEvents, type Plugin } from "@beavory/core";
import { LoggerPlugin } from "@beavory/logger";

declare const supportAgent: Agent;

const audit: Plugin = {
  id: "audit",
  setup(beavory) {
    beavory.hook(sessionEvents.created, (_event, context) => {
      console.log("session created:", context.session.id, context.session.scope());
    });
  },
};

const app = new Controller({
  id: "support-app",
  agent: supportAgent,
  plugins: [new LoggerPlugin(), audit],
});
await app.initialize();
```

During `setup()` a plugin can register tools, hooks, model providers, plugin state, its own Agents and one storage backend. Every registration has a kind and an ID, and IDs must be unique across the whole Controller. The Agent's own tools count too: a plugin that registers a tool named like one of the Agent's tools makes `initialize()` throw `RegistrationConflict`, and so does a second plugin with the same `id`. What a plugin can register is in [Plugins and hooks](../plugins/plugins-and-hooks.md) and the [Plugin reference](../reference/plugin.md).

### Attach and detach while running

A ready Controller can gain or lose plugins without a restart:

```ts
await app.plugins.detach("audit"); // runs the plugin's disposers
await app.plugins.attach(audit);   // runs setup() again
```

New executions see the change. An execution already running keeps the set of plugins, tools and hooks it started with until it ends, so detaching a plugin never pulls a tool out from under a model that is about to call it. `detach()` with an unknown ID does nothing. If an attached plugin's `setup()` throws, its registrations are rolled back and the error is rethrown.

The plugin set also matters when work continues later. A paused or interrupted execution records which tools, providers and decision hooks it ran with. When you resume or recover it, those must still be registered with the same versions; otherwise it rejects with `ResumeIncompatible`. Detaching a plugin with a `tool.before` hook, for example, prevents resuming an execution that started while it was attached. See [What must match to continue](state-and-checkpoints.md#what-must-match-to-continue).

## Choose a storage backend

Without a storage plugin, the Controller keeps everything in an in-memory backend. It needs no setup and is fast, which suits tests and scripts, but every Session and Thread disappears when the process exits. To keep them, add one storage plugin:

```ts
import { Agent, Controller } from "@beavory/core";
import { LibsqlStoragePlugin } from "@beavory/libsql";
import Database from "libsql";

declare const supportAgent: Agent;

const database = new Database("./state.db");
const app = new Controller({
  id: "support-app",
  agent: supportAgent,
  plugins: [new LibsqlStoragePlugin({ database })],
});

try {
  await app.initialize(); // creates the tables it needs
  // ... serve conversations
} finally {
  await app.dispose();
  database.close(); // your connection: close it after the Controller
}
```

- **One backend per Controller.** A second storage registration throws `RegistrationConflict`. Once `initialize()` resolves, the backend is fixed: attaching a storage plugin or detaching the one in use throws `InvalidTransition`.
- **Your application owns the connection.** The plugin creates its tables on `initialize()` but never opens or closes your `Database`, `pg` pool or `MongoClient`. Close it after `dispose()`.
- **The storage plugin goes in `plugins` like any other.** Its position in the array does not matter: the backend is selected after every plugin's `setup()` has run, and any plugin can use it from its `ready` hook on.

Beavory ships three database backends. They store the same data and pass the same conformance suite; they differ in what you run:

| Backend | Package | Good for |
| --- | --- | --- |
| In memory (default) | `@beavory/core` | Tests, scripts and demos. Gone when the process exits; one process only. |
| libSQL / SQLite | [`@beavory/libsql`](../integrations/libsql.md) | One machine, a local file, or a libSQL server. No separate database to run. |
| PostgreSQL | [`@beavory/postgresql`](../integrations/postgresql.md) | Several processes or machines sharing one database. |
| MongoDB | [`@beavory/mongodb`](../integrations/mongodb.md) | Teams already on MongoDB. Needs a replica set or sharded cluster for transactions. |

[Storage](../integrations/storage.md) shows a Session surviving a restart with each of them. To use another database, implement the `StorageBackend` interface, register it from your own plugin with `beavory.storage.register()`, and run `storageConformance` from `@beavory/core/testing/storage-conformance` against it. The [Storage reference](../reference/storage.md) describes the contract. What each backend guarantees across processes is in [State and checkpoints](state-and-checkpoints.md#what-each-backend-guarantees).

### Register record schemas

[Independent records](state-and-checkpoints.md#store-independent-records), such as an audit log, are typed by a `defineRecord` definition. Pass the definitions your application owns in `records`, so every plugin and the [HTTP server](server/index.md) can use them:

```ts
import { z } from "zod";
import { Agent, Controller, defineRecord } from "@beavory/core";

declare const supportAgent: Agent;

const audit = defineRecord({ namespace: "audit", schema: z.object({ action: z.string(), userId: z.string() }) });
const app = new Controller({ id: "support-app", agent: supportAgent, records: [audit] });
```

Two definitions of one namespace with different schemas throw `RegistrationConflict` from the constructor. Over HTTP, only registered namespaces are served; any other answers 404.

## Create, restore and list Sessions

The Controller is where Sessions come from:

```ts
const scope = { userId: "user-17" };

const chat = await app.createSession({
  threadId: "ticket-4821", // creates this Thread and selects it
  scope,
  metadata: { channel: "web" },
});

// Later, for example in another request or after a restart with storage:
const restored = await app.getSession(chat.id, { scope });
if (!restored) throw new Error("No such conversation for this user");

const page = await app.listSessions({ scope, limit: 20 });
console.log(page.items.map(record => [record.id, record.selectedThreadId]), page.nextCursor);
```

`createSession()` stores a new Session and returns a live handle. Its options are all optional:

- `id`: the Session ID. Beavory generates one if you omit it. An ID that exists throws `RegistrationConflict`.
- `threadId`: creates a new Thread with this ID and selects it. A Thread that exists throws `RegistrationConflict`. Without `threadId` the Session has no Thread yet, and `followUp()` throws `ThreadNotSelected` until you call `session.thread.create()` or `session.thread.switch()`.
- `scope`: key-value pairs, such as `{ userId: "user-17" }`, that filter every Thread the Session reads or creates. See [Serve many users](#serve-many-users).
- `model`: the model this Session starts with. Defaults to the Agent's model.
- `metadata`: JSON you want stored with the Session, such as the channel it came from. Read it back with `session.metadata()`.

`getSession(id, { scope })` restores a stored Session with its selected Thread and model, ready for new input. It returns `null` when the Session does not exist or does not match `scope`, so a user cannot open another user's Session by guessing its ID, as long as you pass their scope. It throws instead of returning `null` when the stored Session cannot be used here:

- `SessionAgentMismatch`: the Session belongs to an Agent with another `id`.
- `ModelContextIncompatible`: the stored model connection no longer matches. With `OpenAIChat`, set a fixed `connectionId`, or each process gets a new random one. See [State and checkpoints](state-and-checkpoints.md#restore-a-session-after-a-restart).
- `ThreadNotFound`: the Session's selected Thread was deleted.

A restored Session never continues unfinished work by itself. If the process stopped while an answer was running or waiting for approval, you decide whether to resume, recover or abort it; see [State and checkpoints](state-and-checkpoints.md).

`listSessions()` returns stored records for this Controller's Agent, 50 per page by default and at most 200; pass `nextCursor` back as `cursor` for the next page. They are plain records (`id`, `scope`, `metadata`, `selectedThreadId`, `selectedModel`, timestamps), not live handles: call `getSession()` to work with one. A typical use is a "recent conversations" sidebar.

## Serve many users

One Controller serves every conversation of its Agent, for every user. You do not build a Controller per user or per request. Separate users with **scopes** instead:

```ts
async function openConversation(userId: string, sessionId?: string) {
  const scope = { userId };
  if (sessionId) return app.getSession(sessionId, { scope });
  return app.createSession({ scope, threadId: crypto.randomUUID() });
}
```

A scope is a small JSON object of strings, numbers or booleans, such as `{ userId, orgId }`. Beavory stores it on each Session and Thread and filters every read by it:

- `getSession(id, { scope })` returns `null` for a Session outside the scope.
- `listSessions({ scope })` and `session.thread.list()` only return records that contain every key and value of the scope.
- A Session reads and creates Threads only inside its own scope; switching to a Thread outside it throws `ThreadNotFound`.

A scope is a filter, not authentication. Beavory trusts whatever scope you pass. Your application decides who the caller is and which scope they may use, for example by taking `userId` from a verified session cookie rather than from the request body. On `@beavory/server`, the `scope` function of your [auth options](server/auth.md) does this for every request.

Give each concurrent conversation its own Session. A Session runs one answer at a time and queues the rest, so sharing one Session between two browser tabs makes each tab wait for the other. Sessions are cheap: they are a stored record plus an in-memory queue.

### More than one process

With a database backend, several processes can share the same Controller ID, Agent ID and database, for example behind a load balancer. Each process builds its own Controller. Keep in mind:

- Live state is per process. A Session's queue, subscribers and `state.get()` snapshot live in the process that holds the handle. Route every request for one Session to the same process, or restore it with `getSession()` where the request lands.
- Only one process may write a Thread at a time. An answer started on a Thread that already has an active answer fails with `ThreadBusy`, and Beavory backs this with a lease, so two processes starting at the same moment cannot both win: the loser gets `OwnerActive`. See [Ownership and leases](state-and-checkpoints.md#ownership-and-leases).
- The in-memory backend cannot be shared between processes at all.

## Call the Agent directly once attached

A bound Agent can still be called directly, without a Session:

```ts
const result = await supportAgent.generate("Summarize ticket 4821.", { scope: { userId: "user-17" } });
console.log(result.status, result.threadId);
```

Once an Agent belongs to a Controller, these calls run inside it:

- They throw `ControllerNotReady` until `initialize()` resolves, so initialize the Controller first.
- They use the Controller's plugins, so the logger logs them and plugin tools are available.
- Each call creates a new Thread in the Controller's storage, with the `scope` you pass. `result.threadId` names it, and a Session in the same scope can read it with `session.thread.get(result.threadId)`. The Thread is not attached to any Session.
- They do not queue behind Session work and do not remember earlier direct calls. For a conversation, use a Session.

This is useful for one-off jobs that should still be logged and stored, such as a nightly summary, next to the conversations your Sessions hold.

## One Controller per Agent

The ownership rules are strict on purpose, so you always know which runtime an execution ran in:

- **One Controller per Agent, for life.** Building a second Controller with the same Agent instance throws `AgentAlreadyBound`, even after the first one is disposed. To run the same configuration in a fresh Controller, for example in tests, build a new Agent.
- **One live Controller per ID.** A second Controller with the same `id` in one process throws `RegistrationConflict` until the first is disposed. The same holds for Agent IDs.
- **One Agent per Controller.** For two Agents, such as a support Agent and a billing Agent, build two Controllers. Each has its own plugins and Sessions; they can share one database.
- **Stable IDs for storage.** Stored Sessions belong to an Agent `id`. Keep the Agent `id` stable across deploys, or `getSession()` throws `SessionAgentMismatch` for existing conversations.

## Errors you may see

These are the errors that come from using the Controller in the wrong order or with the wrong objects. Each is a `BeavoryError` with a `code`; check it with `error.code`.

| Code | When | What to do |
| --- | --- | --- |
| `ControllerNotReady` | You called a method, or `agent.generate()` on a bound Agent, before `initialize()` resolved. | Await `initialize()` first. |
| `Disposed` | You used the Controller or one of its Sessions after `dispose()` started, or called `initialize()` after `dispose()`. | Build a new Agent and Controller. |
| `AgentAlreadyBound` | The Agent already belongs to another Controller. | Build a new Agent. |
| `RegistrationConflict` | Another live Controller has this `id`; two plugins or tools share an ID; a Session or Thread ID already exists; or a second storage backend was registered. | Use unique IDs; register one backend. |
| `InvalidTransition` | You attached a storage plugin, or detached the one in use, after `initialize()`. | Choose storage before `initialize()`. |
| `SessionAgentMismatch` | `getSession()` found a Session that belongs to another Agent ID. | Restore it with the Controller of that Agent. |
| `ModelContextIncompatible` | `getSession()` found a stored model connection that differs from the current one. | Keep a fixed `connectionId` on your model. |
| `InvalidConfiguration` | A scope has a value that is not a string, finite number or boolean, or a `limit` is outside 1 to 200. | Fix the argument. |

The full list is in the [Errors reference](../reference/errors.md).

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

## Related

| Goal | Start here |
| --- | --- |
| Hold a conversation, switch threads and models | [Sessions and threads](sessions-and-threads.md) |
| Understand what is saved and continue after a restart or crash | [State and checkpoints](state-and-checkpoints.md) |
| Store state in libSQL, PostgreSQL or MongoDB | [Storage](../integrations/storage.md) |
| Write your own storage backend | [Reference: Storage](../reference/storage.md) |
| Write a plugin or hook | [Plugins and hooks](../plugins/plugins-and-hooks.md) |
| Serve Sessions over HTTP | [Server](server/index.md#add-sessions-with-a-controller) |
| Test without a model provider | [Reference: Testing](../reference/testing.md) |

Every method and error is in the [Controller reference](../reference/controller.md).
