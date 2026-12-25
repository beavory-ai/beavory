---
title: Choose storage
description: "Keep conversations in memory or in a database, and register schemas for your own records."
---

# Choose storage

Storage decides what is left when your process stops. The Controller starts with memory; a plugin replaces it with a database.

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
| libSQL / SQLite | [`@beavory/libsql`](../../integrations/libsql.md) | One machine, a local file, or a libSQL server. No separate database to run. |
| PostgreSQL | [`@beavory/postgresql`](../../integrations/postgresql.md) | Several processes or machines sharing one database. |
| MongoDB | [`@beavory/mongodb`](../../integrations/mongodb.md) | Teams already on MongoDB. Needs a replica set or sharded cluster for transactions. |

[Storage](../../integrations/storage.md) shows a Session surviving a restart with each of them. To use another database, implement the `StorageBackend` interface, register it from your own plugin with `beavory.storage.register()`, and run `storageConformance` from `@beavory/core/testing/storage-conformance` against it. The [Storage reference](../../reference/storage.md) describes the contract. What each backend guarantees across processes is in [State and checkpoints](../storage/leases.md#what-each-backend-guarantees).

### Register record schemas

[Independent records](../storage/records.md#store-independent-records), such as an audit log, are typed by a `defineRecord` definition. Pass the definitions your application owns in `records`, so every plugin and the [HTTP server](../server/index.md) can use them:

```ts
import { z } from "zod";
import { Agent, Controller, defineRecord } from "@beavory/core";

declare const supportAgent: Agent;

const audit = defineRecord({ namespace: "audit", schema: z.object({ action: z.string(), userId: z.string() }) });
const app = new Controller({ id: "support-app", agent: supportAgent, records: [audit] });
```

Two definitions of one namespace with different schemas throw `RegistrationConflict` from the constructor. Over HTTP, only registered namespaces are served; any other answers 404.
