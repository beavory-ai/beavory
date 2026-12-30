---
title: Storage
description: "Choose a database, and know what Beavory saves in it and when."
---
# Storage

Beavory saves a conversation's progress while it runs. Each save is a **checkpoint**: a snapshot of the Thread's messages, plugin state and, while an answer is running, exactly where that answer stands. Checkpoints are written at the points a recovery needs, such as before each model call and after a tool returns, and each one replaces the previous one as the Thread's current state in a single atomic step.

Because of checkpoints, an answer can wait days for a person's approval, continue after your process restarts, be recovered after a crash, or be forked to try another direction. By default checkpoints live in memory and are lost when the process stops; give Beavory a database `storage` and they survive restarts. This section explains what is saved, how several processes share one database, and where to keep your own data. To choose and connect a database, see [Choose storage](#choose-storage).

## Choose storage

**Without `storage`, everything is kept in memory and is lost when the process stops.** That suits tests and scripts. To keep it, create one storage object on your own database connection and give it to `Beavory`:

```ts
import { Agent, Controller } from "@beavory/core";
import { Evals } from "@beavory/evals";
import { Graph } from "@beavory/graph";
import { LibsqlStorage } from "@beavory/libsql";
import { Beavory } from "@beavory/server";
import Database from "libsql";

declare const supportAgent: Agent;
declare const reportGraph: Graph<any>;

const database = new Database("./app.db");
const beavory = new Beavory({
  storage: new LibsqlStorage({ database }),
  controllers: [new Controller({ id: "support-app", agent: supportAgent })],
  graphs: [reportGraph],
  evals: new Evals({ agents: [supportAgent] }),
});
```

Conversations, graph runs and datasets now all live in `app.db`. Without a server, for example in a command-line program, give `storage` to what stores something:

```ts
import { Agent, Controller } from "@beavory/core";
import { LibsqlStorage } from "@beavory/libsql";
import Database from "libsql";

declare const supportAgent: Agent;

const database = new Database("./app.db");
const app = new Controller({
  id: "support-app",
  agent: supportAgent,
  storage: new LibsqlStorage({ database }),
});

try {
  await app.initialize(); // creates the tables it needs
  // ... serve conversations
} finally {
  await app.dispose();
  database.close(); // your connection: close it after the Controller
}
```

| Where | What it stores | Without its own `storage` and outside `Beavory` |
| --- | --- | --- |
| `new Beavory({ storage })` | Everything registered on it | |
| `new Controller({ storage })` | Sessions, Threads, checkpoints and records | Memory |
| `new Graph({ storage })` | The graph's runs | Nothing is stored |
| `new Evals({ storage })` | Datasets, experiments and scores | Memory |

- **The nearest one wins.** A Controller, Graph or Evals with its own `storage` keeps it; the others use the one of their `Beavory`. If that has none, they share one memory.
- **Give it from the start.** A Controller that already runs in memory cannot move to the storage of a `Beavory` that is created later; the constructor throws `InvalidConfiguration`.
- **An Agent registered directly in `agents` stores nothing.** Put it in a Controller to keep its conversations.
- **Your application owns the connection.** Beavory creates its tables when a part is first used, but never opens or closes your `Database`, `pg` pool or `MongoClient`. Close it after `dispose()` or `shutdown()`.
- **`MemoryStorage`.** `new MemoryStorage()` from `@beavory/core` is the default. Create it yourself only to share one memory without a `Beavory`.

Beavory ships three database storages. They store the same data and pass the same conformance suite; they differ in what you run:

| Backend | Package | Good for |
| --- | --- | --- |
| In memory (default) | `@beavory/core` | Tests, scripts and demos. Gone when the process exits; one process only. |
| libSQL / SQLite | [`@beavory/libsql`](../integrations/libsql.md) | One machine, a local file, or a libSQL server. No separate database to run. |
| PostgreSQL | [`@beavory/postgresql`](../integrations/postgresql.md) | Several processes or machines sharing one database. |
| MongoDB | [`@beavory/mongodb`](../integrations/mongodb.md) | Teams already on MongoDB. Needs a replica set or sharded cluster for transactions. |

[Storage](../integrations/storage.md) shows a Session surviving a restart with each of them. To use another database, see [Write your own](#write-your-own). What each backend guarantees across processes is in [State and checkpoints](#what-each-backend-guarantees).

## Share the database with your application

Use the connection your application already has. By default Beavory's tables stand beside yours, with plain names:

```ts
import { PostgresqlStorage } from "@beavory/postgresql";
import { Pool } from "pg";

const pool = new Pool({ connectionString: process.env.POSTGRES_URL }); // the pool of your application
const storage = new PostgresqlStorage({ pool });
```

To tell its tables apart from yours, give them a prefix with `namespace`, or a PostgreSQL schema of their own with `schema`:

| | Default | `namespace: "beavory"` | A place of their own |
| --- | --- | --- | --- |
| PostgreSQL | `public.threads` | `public.beavory_threads` | `schema: "ai"` gives `ai.threads` |
| libSQL / SQLite | `threads` | `beavory_threads` | Another database file |
| MongoDB | `threads` | `beavory_threads` | Another `Db` |

- **A name you already use is never touched.** When your database has, for example, its own `sessions` table, opening the storage fails with `InvalidConfiguration` before anything is created. The message names the table and the option to set.
- **Choose before you store data.** Changing `namespace` or `schema` later starts with empty tables; the old ones stay where they are.
- **PostgreSQL rights.** The database user needs the right to create tables in the schema. Since PostgreSQL 15 only the database owner has it in `public`. With `schema`, a missing schema is created, which needs `CREATE` on the database. PostgreSQL limits a name to 63 bytes, so a `namespace` may have at most 29 characters.
- **Migration tools.** Beavory creates its own tables. A tool that compares your database with your models, such as Prisma or Drizzle, may offer to drop tables it does not know. Exclude Beavory's tables there; a `schema` or `namespace` of their own makes that one rule.
- **Transactions.** Your writes and Beavory's are separate transactions. On libSQL they share your one connection, so do not `await` anything while you hold a transaction open: a write of Beavory in that time fails with `cannot start a transaction within a transaction`. Finish the transaction first, or use a second connection. If your write must match an answer, write it from a [tool](agents/tools.md) and make it safe to repeat.

### Register record schemas

[Independent records](#records), such as an audit log, are typed by a `defineRecord` definition. Pass the definitions your application owns in `records`, so every plugin and the [HTTP server](server/index.md) can use them:

```ts
import { z } from "zod";
import { Agent, Controller, defineRecord } from "@beavory/core";

declare const supportAgent: Agent;

const audit = defineRecord({ namespace: "audit", schema: z.object({ action: z.string(), userId: z.string() }) });
const app = new Controller({ id: "support-app", agent: supportAgent, records: [audit] });
```

Two definitions of one namespace with different schemas throw `RegistrationConflict` from the constructor. Over HTTP, only registered namespaces are served; any other answers 404.

## When you need to act

Most of the time checkpoints work without your involvement. These are the situations where you decide what happens:

| Situation | What Beavory does | What you do |
| --- | --- | --- |
| A tool or hook asks a person for input | Saves the question and pauses | [Resume it](sessions/suspend-and-resume.md) with the answer, now or after a restart |
| Your process restarts between conversations | Nothing; the conversations are in storage | [Restore the Sessions](sessions/index.md#restore-after-a-restart) with `controller.getSession()` |
| Your process crashes while an answer is running | Leaves the answer marked active in the Thread | Recover it or drop it: [in a Session](sessions/errors-and-retries.md#recover-after-a-crash), or [for a direct Agent call](agents/errors-and-retries.md#recover-after-a-crash) |
| An answer fails, for example on a provider rate limit | Ends it as `failed` and keeps its input in the Thread | Call `session.recover()` to [retry it](agents/errors-and-retries.md#retry-a-failed-execution), or send new input |
| The crash happened while waiting for the model | Refuses to guess whether the provider finished | Register a `model.recover` hook, or abort |
| The crash happened while a tool was running | Refuses to guess whether the tool's action happened | Give the tool a [`recovery`](agents/tools.md#recover-a-tool-call), or accept `ToolOutcomeUnknown` |
| Two processes write the same Thread | Lets one hold a lease; the other gets `OwnerActive` | Route a conversation to one process, or retry later |
| You want to try another direction | Copies the Thread at a checkpoint | Call `session.thread.fork()` |

## Choosing where to keep data

| Data | Keep it in | Rewinds and forks with the conversation | Notes |
| --- | --- | --- | --- |
| Messages and tool results | The Thread, automatically | Yes | Read with `getHistory()` |
| Plugin data about one conversation: counters, summaries, flags | Thread plugin state, `beavory.state.define()` | Yes, per the `fork` rule | Saved with checkpoints |
| Scratch data for one answer or turn | `context.state.withOwner({ type: "stream", id })` | Dropped when the answer ends | |
| Settings for a user's Session or for the Agent | `context.state.owned({ type: "session", id })` | No | Compare-and-set; not atomic with checkpoints |
| Logs, audits, classifier results | Independent records, `defineRecord` and `storage.records` | No | Append-only, typed by a schema, listed by namespace and scope |
| Queues, claims, data you query by many fields | Your plugin's own tables | No | You own the schema and migrations |

## Checkpoints

A checkpoint is a saved position in a conversation. You rarely read one yourself, but they decide what you can continue after a restart.

### What is saved

| Saved | Read it with |
| --- | --- |
| Messages, including tool calls and tool results | `session.thread.getHistory()` |
| Checkpoints: one at each point a recovery needs, with where a running answer stands | `thread.listCheckpoints()`, `thread.getCheckpoint(id)`, `thread.snapshot()` |
| Execution records: each answer (a **Stream**), its turns, model attempts and tool executions, with status, timing, usage and errors | `thread.listStreams()`, `listTurns()`, `listModelAttempts()`, `listToolExecutions()` |
| Pending and answered questions from paused tools or hooks | `session.state.get().interrupt`, `thread.listInterrupts()` |
| The Session: its scope, metadata, selected Thread and model | `controller.listSessions()`, `controller.getSession()` |
| [Plugin state](../plugins/plugins-and-hooks/state.md#save-it-with-the-conversation) | The plugin's hooks, or `thread.snapshot()` |
| [Independent records](#records) | `storage.records` |

Some things are **not** saved:

- **Input queued with `followUp()` that has not started yet.** It lives in the Session's memory, and a crash loses it. Once an answer starts, its input message is in the first checkpoint.
- **`session.state.get()` snapshots and `state.changed` events.** They are built from events for rendering. A restored Session rebuilds its snapshot once from storage.
- **Your `subscribe()` observers.** Subscribe again after you restore a Session.
- **Text while it streams.** A reply is saved when the model finishes it. A crash in the middle of a reply loses the partial text; see [Recover after a crash](sessions/errors-and-retries.md#recover-an-answer).

To inspect a Thread, get a handle and read its pages:

```ts
const thread = await session.thread.get("conversation-42");
if (thread) {
  const { activeStreamId, usage, state } = await thread.snapshot();
  const streams = await thread.listStreams({ limit: 10 });
  const failedTools = await thread.listToolExecutions({ status: "failed" });
  console.log(activeStreamId, usage, state.messages.length, streams.items.map(item => item.status), failedTools.items.length);
}
```

Every list returns `{ items, nextCursor }`, 50 items by default and at most 200 per page; pass `nextCursor` back as `cursor` for the next page. The four execution lists take a `status`, such as `"failed"`, applied before paging. `snapshot()` returns the current checkpoint plus `activeStreamId`, the answer that is running, paused or left unfinished (otherwise `null`), and `usage`, the token totals of every model call in the Thread. [Storage](../integrations/storage.md#read-stored-data) shows more queries.

### What a checkpoint holds while an answer runs

A checkpoint also records where the running answer is. That includes the `context` passed to `generate()` or `followUp()`, after the Agent's `contextSchema` has checked it. It lets a resume or recovery, even after a restart, continue with the same context. Every checkpoint the answer writes stores it, and those checkpoints stay in the Thread's history after the answer ends: `thread.listCheckpoints()`, `thread.getCheckpoint(id)` and the HTTP checkpoint routes return them until the Thread is deleted, and the database keeps them until you [`purge()`](#what-each-backend-guarantees) it. Only the `Terminal` checkpoint, which becomes the current one, has `execution: null`. It is stored as plain data: do not put secrets or data you must not keep in it.

### How checkpoints are written

A Thread's checkpoints form a chain. Each one has a `revision` one higher than its parent and a `cause` that says why it was written:

| Cause | Written when |
| --- | --- |
| `ThreadCreated`, `ForkCreated` | A Thread is created or forked |
| `InputCommitted` | An answer starts and its input is added to the history |
| `MessageCommitted` | The model's reply, a tool result, a delivered signal, an output repair message or the output of a handled input is added to the history |
| `ExecutionTransition` | A model call or a tool is about to run, a tool returned its result, a model call failed, a model call that a hook or tool made itself ended, a hook returned a decision, or a signal was accepted |
| `PluginStateCommitted` | A plugin saves its state on purpose with `context.state.commit()` |
| `Suspended`, `Resumed` | An answer pauses for input, or continues after it |
| `Terminal` | An answer ends: completed, stopped, failed or cancelled |

Plugins can observe every checkpoint with the `checkpoint.committed` event. A plain question and answer writes four: `InputCommitted`, one `ExecutionTransition` before the model call, `MessageCommitted` for the reply and `Terminal`. A turn that calls a tool adds five: before the tool runs, its result, its message, the next model call and its reply. What changes in between, such as a turn that starts or ends, is saved with the next checkpoint. A pause, `context.state.commit()`, an accepted signal and each decision a hook returns write a checkpoint at once. You rarely read them one by one; they exist so that Beavory always has a recent, consistent position to continue from.

This is how an Agent in a [Controller](controller.md) works, with or without a Session. A standalone Agent has no storage to recover from, so it does not write its steps. It writes a checkpoint when it pauses, which holds everything up to that point, and then one for each answer, for a signal sent while it waits, and for the end. An execution that never pauses writes none and sends no `checkpoint.committed`.

Each checkpoint is written in one atomic step that also checks the Thread's revision and the writer's lease. Beavory sends only the messages that are new since the previous checkpoint, not the whole history. A checkpoint, the messages it adds and the execution records it changes become visible together or not at all. If two writers race, the second commit is refused with `CommitConflict` or `OwnershipLost` instead of overwriting the first.

Old checkpoints stay readable. `thread.listCheckpoints()` lists them oldest first, and you can read the history as it was at any of them:

```ts
const { items } = await thread.listCheckpoints({ limit: 200 });
const firstAnswer = items.find(checkpoint => checkpoint.cause === "Terminal");
if (firstAnswer) {
  const before = await thread.getHistory({ atCheckpointId: firstAnswer.id });
  console.log(before.items.length); // the history right after the first answer ended
}
```

## Several processes

### Ownership and leases

Only one process may write a Thread at a time. Before an answer starts, resumes or recovers, the process takes a **lease** on the Thread: a lock with an owner and an expiry time. While the answer runs, the process renews the lease every 10 seconds; each lease lasts 30 seconds. When the answer ends or pauses, the lease is released.

This has consequences you will see:

- **`OwnerActive`.** Another process holds a live lease on the Thread. After a crash, the dead process's lease lives up to 30 seconds, so a `recover()` right after a restart can reject with `OwnerActive`. Wait and try again. Two processes that start answers on the same Thread at the same moment get the same error, and only one answer runs.
- **`ThreadBusy`.** A new answer on a Thread that already has an active answer (running, paused or unfinished) fails with `ThreadBusy`, from any process. A Session's queue prevents this for its own input; it happens when two Sessions, or a Session and another caller, write one Thread.
- **A renewal that fails.** When a renewal fails because the lease expired or another process took the Thread, the answer stops at once with `OwnershipLost`. Any other failure, such as a storage timeout or a database failover, does not stop it: Beavory retries the renewal every 2 seconds, one at a time, and stops the answer with `OwnershipLost` only when no renewal succeeded by 5 seconds before its lease expires, counted from when the lease was taken or last renewed, so another process that takes the Thread over never runs beside it.
- **`OwnershipLost`.** A process that stalls longer than the lease, for example during a long garbage collection pause, can lose its lease to another process. Its next checkpoint is then refused, and its answer fails with `OwnershipLost` instead of overwriting the other process's work. Each new lease gets a higher **fencing token**, and backends check it on every commit, so a stale owner can never write again, even if it reuses its old owner name.

Paused answers hold no lease, so a person's answer can be handled by whichever process receives it. With several processes, keep one live Session handle per conversation, and route requests for that conversation to the process that holds it when you can; the lease protects your data when you cannot.

### What each backend guarantees

Every backend stores the same data and passes the same conformance suite: atomic checkpoint commits, compare-and-set on Sessions and owned plugin state, leases with fencing tokens, scope filtering, Thread paging in creation order, duplicate Thread IDs and batch records, forks and their lineage, the purge rules and `Disposed` after `close()`. They differ in durability and in how they coordinate processes:

| Backend | Survives a restart | Several processes | How writes are coordinated | Limits to know |
| --- | --- | --- | --- | --- |
| In memory | No | No | Inside the process | Everything is lost when the process stops. |
| libSQL / SQLite | Yes | Yes, on one database file or libSQL server | Transactions; the lease is checked again inside the committing transaction | SQLite calls are synchronous, so large writes block the event loop. |
| PostgreSQL | Yes | Yes | Transactions with advisory locks; lease expiry uses the database clock | Every instance must use the same database, `schema` and `namespace`. |
| MongoDB | Yes | Yes | Snapshot transactions with majority acknowledgement; lease expiry uses the server clock | Needs a replica set or sharded cluster. Each message, record or plugin state must fit MongoDB's 16 MiB document limit. |

Deleting a Thread is a soft delete in every backend; `purge()` removes it for good, but only after a soft delete, while it has no active answer or live lease, and once no fork points at it. None of the backends removes tables that plugins own.

To use another database, see [Write your own](#write-your-own).

## Records

Audit entries, classifier decisions and usage reports are not part of a conversation. Store them as records in the same database.

Some data has nothing to do with a conversation's position: an audit log entry, a classifier's input and decision, a usage report. Store it as an **independent record**: an append-only JSON document in a namespace, tagged with a scope, in the same database. Records are not part of checkpoints, so they do not rewind, fork or disappear with a Thread.

Each namespace is described by a definition with a Zod schema. Register it with the Controller, or from a plugin with `beavory.storage.records.define()`, then pass the definition to every call:

```ts
import { z } from "zod";
import { Controller, defineRecord, stream, type Plugin, type Scope } from "@beavory/core";

export const answerAudit = defineRecord({
  namespace: "answer-audit",
  schema: z.object({
    threadId: z.string().nullable(),
    status: z.string(),
    reason: z.string().nullable().default(null),
  }),
});

export const answerAuditPlugin: Plugin = {
  id: "answer-audit",
  setup(beavory) {
    beavory.storage.records.define(answerAudit); // or new Controller({ ..., records: [answerAudit] })
    beavory.hook(stream.end, async event => {
      await beavory.storage.records.append(answerAudit, {
        scope: (event.scope ?? {}) as Scope, // the Thread's scope, such as { userId: "u1" }
        data: { threadId: event.threadId ?? null, status: event.payload.status, reason: event.payload.reason },
      });
    });
  },
};

// Later, for one user, from a plugin:
// await beavory.storage.records.list(answerAudit, { scope: { userId: "u1" } })
// → items like { id, namespace: "answer-audit", scope: { userId: "u1" }, data: { threadId: "t", status: "completed", reason: null }, createdAt }
```

A process that stops right after an answer's last checkpoint never sends its `stream.end`, so that answer has no audit record. If every answer needs one, put `event.streamId` in `data`, and after a restart compare the records with the stored Streams; see [Recover after a crash](sessions/errors-and-retries.md#recover-an-answer).

- `define(definition)` registers a namespace. Several plugins may define the same definition; the namespace stays registered while any of them is attached. Another schema for a registered namespace throws `RegistrationConflict`, and so does using a definition that is not registered. `new Controller({ records: [...] })` registers definitions that every plugin and the [HTTP server](server/index.md) can use.
- `append(definition, { data, scope?, id? })` parses `data` with the schema and stores the parsed value (with defaults filled in), which must be JSON. It returns the record with `id` and `createdAt`, and `data` typed by the schema's output. Records are never updated; an `id` already used in the namespace throws `RegistrationConflict`.
- `get(definition, id, { scope })` returns one record, or `null` when it is missing or outside `scope`.
- `list(definition, { scope, limit, cursor })` pages through a namespace, oldest first, 50 per page by default. Omitting `scope` lists every scope, so pass the caller's scope.
- **Validation.** Data that does not match the schema throws `InvalidData` with `details.target: "record"` and `details.namespace`, and nothing is stored. Reads parse every stored row too, so a row written by an older schema or straight through the backend fails `get` and `list` with `InvalidData` naming `details.namespace` and `details.id`; the row itself is left as it was. A record schema must therefore accept its own output: `.trim()` and `.default()` are fine, a transform that changes the type is not and throws `InvalidConfiguration` on `append`.
- Before the Controller is ready, `append`, `get` and `list` throw `ControllerNotReady`. Define records in `setup` and use them from hooks that run after `initialize()`, such as `ready`, execution hooks or your own code.

Outside a Controller, for example in a batch job, wrap the storage's untyped record port: `createRecords((await storage.state()).records)` returns the same `define`, `append`, `get` and `list`. The backend port itself (`backend.records`) takes a namespace string and JSON data with no schema. [Storage](../integrations/storage.md#store-independent-records) shows a complete example. For job queues, claims or indexed queries, a plugin should own its own tables instead.

## Write your own

A storage is an object with one method for each part it can store. Write only the parts you need:

| Interface | Method | Returns | Check it with |
| --- | --- | --- | --- |
| `AgentStorage` from `@beavory/core` | `state()` | A [`StorageBackend`](../reference/storage.md#storagebackend) | `storageConformance` from `@beavory/core/testing/storage-conformance` |
| `GraphStorage` from `@beavory/graph` | `graph()` | A [`GraphStore`](../reference/graph.md#graphstore) | `graphStoreConformance` from `@beavory/graph/testing` |
| `EvalStorage` from `@beavory/evals` | `evals()` | An [`EvalStore`](../reference/evals.md#evalstore) | `evalStoreConformance` from `@beavory/evals/testing` |

```ts
import type { AgentStorage, StorageBackend } from "@beavory/core";

declare function openMyBackend(url: string): Promise<StorageBackend>;

class MyStorage implements AgentStorage {
  #state?: Promise<StorageBackend>;
  constructor(private readonly url: string) {}
  state() {
    return this.#state ??= openMyBackend(this.url); // opened once, shared by all who ask
  }
}
```

Several Controllers can ask for the same part, so return the same object to all. Beavory does not close it.

## Related

| Goal | Start here |
| --- | --- |
| Store state in libSQL, PostgreSQL or MongoDB | [Storage](../integrations/storage.md) |
| Write a tool that asks for approval | [Tools](agents/tools.md) |
| Pause from a hook, or retry a model call on recovery | [Plugins and hooks](../plugins/plugins-and-hooks/index.md) and [Reference: Decisions](../reference/decisions.md) |
| Run an outside action at most once from a plugin | [Reference: effects](../reference/plugin.md#effects) |
| Hold a conversation and switch threads | [Sessions](sessions/index.md) |
| Look up the storage contracts | [Reference: Storage](../reference/storage.md) |

For every method, see the [Thread](../reference/thread.md), [Session](../reference/session.md) and [Storage](../reference/storage.md) references.
