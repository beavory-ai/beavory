---
title: Storage
description: Store Sessions, threads, checkpoints and records in libSQL, PostgreSQL or MongoDB instead of memory.
---

# Storage

Goal: restore a Session after the process restarts, then inspect what was stored.

Prerequisites: [Sessions and threads](../docs/sessions-and-threads.md) and [State and checkpoints](../docs/state-and-checkpoints.md). A Controller keeps state in memory by default; a storage plugin moves it to a database. Register exactly one backend per Controller, before `initialize()`.

## 1. Install a backend

```sh
npm install @beavory/core @beavory/libsql libsql@0.5.29
```

On Windows (x64), the native `libsql` 0.5.29 driver can end the whole process when many databases are open and are closed together: in our runs often with 20 or 40, once with 10, never with 6 or fewer. Open few, or close each when you no longer need it.

The root entry covers state and checkpoints. Vector storage lives in `@beavory/libsql/vector` and needs `@beavory/rag`; see [Retrieve with RAG](../docs/rag.md).

## 2. Save and restore a Session

Save as `storage.ts`. The database, Agent ID and model `connectionId` must stay the same across runs.

```ts
import { Agent, Controller, text as textEvents, stream } from "@beavory/core";
import { OpenAIChat } from "@beavory/openai";
import Database from "libsql";
import { LibsqlStoragePlugin } from "@beavory/libsql";

const agent = new Agent({
  id: "assistant",
  model: new OpenAIChat({
    connectionId: "primary-openai",
    apiKey: process.env.OPENAI_API_KEY!,
    model: process.env.OPENAI_MODEL!,
  }),
});
const database = new Database("./state.db");
const controller = new Controller({
  id: "my-app",
  agent,
  plugins: [new LibsqlStoragePlugin({ database })],
});

try {
  await controller.initialize();
  const scope = { userId: "demo-user" };
  const savedId = process.argv[2];
  const session = savedId
    ? await controller.getSession(savedId, { scope })
    : await controller.createSession({ scope });
  if (!session) throw Error("Session not found in this scope");
  if (!session.thread.getId()) await session.thread.create({ title: "Saved chat" });
  console.log("Save this Session ID:", session.id);
  console.log("Previous messages:", (await session.thread.getHistory()).items);

  let unsubscribe = () => {};
  const completed = new Promise<void>((resolve, reject) => {
    unsubscribe = session.subscribe(event => {
      if (event.type === textEvents.delta) process.stdout.write(event.payload.delta);
      if (event.type === stream.end) resolve();
      if (event.type === stream.error) reject(Error(event.payload.error.message));
      if (event.type === stream.suspended) reject(Error("Execution needs a resume response"));
    });
  });
  try {
    await session.followUp(process.argv[3] ?? "Hello again.");
    await completed;
    console.log();
  } finally {
    unsubscribe();
  }
} finally {
  try {
    await controller.dispose();
  } finally {
    database.close();
  }
}
```

Your application owns the database connection: create it, and close it after `controller.dispose()`.

## 3. Check it works

```sh
node --env-file=.env storage.ts
node --env-file=.env storage.ts SESSION_ID "What did we discuss?"
```

The first run prints a Session ID. The second restores that Session and prints its earlier messages. Use the same nonsecret `connectionId` with the same provider endpoint; a random one per run is not a durable model binding.

## Use another backend

Swap the import, connection and plugin; do not register several backends.

PostgreSQL (`npm install @beavory/postgresql pg`, plus `@types/pg` for TypeScript):

```ts
import { Pool } from "pg";
import { PostgresqlStoragePlugin } from "@beavory/postgresql";

const pool = new Pool({ connectionString: process.env.POSTGRES_URL!, max: 10 });
const storage = new PostgresqlStoragePlugin({ pool, schema: "agent_state" });
// Controller options: plugins: [storage]; after disposing the Controller: await pool.end()
```

MongoDB (`npm install @beavory/mongodb mongodb`):

```ts
import { MongoClient } from "mongodb";
import { MongoDBStoragePlugin } from "@beavory/mongodb";

const client = new MongoClient(process.env.MONGODB_URL!, { maxPoolSize: 10 });
await client.connect();
const storage = new MongoDBStoragePlugin({
  database: client.db("my_agent"),
  namespace: "app",
});
// Controller options: plugins: [storage]; after disposing the Controller: await client.close()
```

MongoDB needs a replica set or sharded deployment that supports transactions. Collection and table names have no prefix (`threads`, `sessions`). `namespace` prefixes libSQL and MongoDB names (`app_threads`); PostgreSQL uses a `schema` (default `beavory`). When something of your own in the database, such as a table, collection, view or index, already has a name the storage needs, opening it fails with `InvalidConfiguration`; set `namespace` for libSQL and MongoDB, or a `schema` of its own for PostgreSQL.

In MongoDB, do not create Beavory's collections yourself: open the storage once with a user who may create collections and indexes.

## Read stored data

| API | Data |
| --- | --- |
| `controller.listSessions({ scope })` | Stored Sessions for this Agent |
| `session.thread.list()` | Threads in the Session scope |
| `session.thread.getHistory()` | Messages, including tool calls and results |
| `thread.snapshot()` | Current checkpoint state and usage |
| `thread.listCheckpoints()` | Checkpoint history |
| `thread.listStreams()`, `listTurns()`, `listModelAttempts()`, `listToolExecutions()` | Execution records |

Pages return `{ items, nextCursor }`. The four execution lists accept `{ status, limit, cursor }`, filtered before pagination:

```ts
const failedTools = await thread.listToolExecutions({ status: "failed", limit: 20 });
const next = failedTools.nextCursor
  ? await thread.listToolExecutions({ status: "failed", cursor: failedTools.nextCursor })
  : null;
```

## Store independent records

Records hold JSON that must be inspected apart from any conversation, such as a classifier's input and result. They need no Agent, Controller or Session:

```ts
import Database from "libsql";
import { z } from "zod";
import { createRecords, defineRecord } from "@beavory/core";
import { createLibsqlBackend } from "@beavory/libsql";

const decisions = defineRecord({
  namespace: "decisions",
  schema: z.object({ request: z.object({ question: z.string() }), response: z.object({ escalate: z.boolean() }) }),
});

const database = new Database("./state.db");
try {
  const backend = await createLibsqlBackend({ database });
  try {
    const records = createRecords(backend.records);
    records.define(decisions);
    const scope = { userId: "demo-user" };
    const record = await records.append(decisions, {
      scope,
      data: { request: { question: "Escalate?" }, response: { escalate: true } },
    });
    console.log(await records.get(decisions, record.id, { scope })); // data typed by the schema
    console.log((await records.list(decisions, { scope, limit: 20 })).items);
  } finally {
    await backend.close();
  }
} finally {
  database.close();
}
```

`createRecords` puts the typed facade over the backend's untyped `records` port: `append` validates `data` with the schema, and reads parse each row again (`InvalidData`, `details.target: "record"`). Appending never updates a record, and a duplicate `(namespace, id)` throws `RegistrationConflict`. `list` defaults to 50 items (range 1-200). Omitting `scope` queries every scope, so pass the caller's scope. Records are not part of checkpoints, forks or Thread deletion. Inside a plugin, `define` the record in `setup()` and use `beavory.storage.records` after the `ready` hook fires; see [Store independent records](../docs/state-and-checkpoints.md#store-independent-records).

## Store graph runs

Graph runs have their own tables, separate from records. Each database package exports a graph store from its `./graph` entry: `createLibsqlGraphStore`, `createPostgresqlGraphStore` and `createMongoDBGraphStore`. See [Build workflows with graphs](../docs/graph.md#store-runs).

## Next steps

- [Trace executions](opentelemetry.md) and keep turn numbering across restarts with a storage backend.
- Store vectors with [RAG](../docs/rag.md).
