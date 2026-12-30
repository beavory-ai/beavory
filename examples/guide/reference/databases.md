---
title: Databases
description: The storages and vector stores for libSQL, PostgreSQL and MongoDB.
---

# Databases

`@beavory/libsql`, `@beavory/postgresql` and `@beavory/mongodb` have the same two classes. You create the database connection and close it; Beavory creates its own tables, collections and indexes in it.

| Class | libSQL | PostgreSQL | MongoDB |
| --- | --- | --- | --- |
| Storage | `LibsqlStorage` | `PostgresqlStorage` | `MongoDBStorage` |
| Vector store | `LibsqlVectorStore` | `PostgresqlVectorStore` | `MongoDBVectorStore` |

Vector stores are imported from the package's `/vector` entry.

## Usage example

```ts
import Database from "libsql";
import { Controller } from "@beavory/core";
import { LibsqlStorage } from "@beavory/libsql";

const database = new Database("./app.db");
const controller = new Controller({ id: "app", agent, storage: new LibsqlStorage({ database }) });
await controller.initialize();
```

## Connection options

Every class below takes the options of its database.

| Options | Field | Type | Default | Description |
| --- | --- | --- | --- | --- |
| `LibsqlStorageOptions` | `database` (required) | `libsql` `Database` | | Your open database. |
| | `namespace` | `string` | none | Prefix of the table names: `"app"` gives `app_threads`. |
| `PostgresqlStorageOptions` | `pool` (required) | `pg` `Pool` | | Your pool. |
| | `schema` | `string` | `"public"` | The PostgreSQL schema that holds the tables. A missing one is created. |
| | `namespace` | `string` | none | Prefix of the table and index names: `"app"` gives `app_threads`. At most 29 characters, because PostgreSQL cuts names after 63 bytes. |
| `MongoDBStorageOptions` | `database` (required) | `mongodb` `Db` | | Your database, on a deployment with transactions. |
| | `namespace` | `string` | none | Prefix of the collection names: `"app"` gives `app_threads`. |

## Storages

Give one to [`Beavory`](server.md), or to a [`Controller`](controller.md), a [`Graph`](graph.md) or [`Evals`](evals.md), as `storage`.

### new LibsqlStorage()

```ts
new LibsqlStorage(options: LibsqlStorageOptions)
```

### new PostgresqlStorage()

```ts
new PostgresqlStorage(options: PostgresqlStorageOptions)
```

### new MongoDBStorage()

```ts
new MongoDBStorage(options: MongoDBStorageOptions)
```

A wrong connection, `schema` or `namespace` throws `InvalidConfiguration` here. Nothing is read or created yet.

### Methods

Beavory calls these; you need them only to read a part directly. Each opens its part and creates its tables at the first call, and returns the same object to every caller. After a failed opening, the next call tries again. A name in the database that is not Beavory's rejects with `InvalidConfiguration`.

| Method | Returns | Holds |
| --- | --- | --- |
| `state()` | `Promise<`[`StorageBackend`](storage.md#storagebackend)`>` | Sessions, Threads, checkpoints and records |
| `graph()` | `Promise<`[`GraphStore`](graph.md#graphstore)`>` | Graph runs. Needs `@beavory/graph` |
| `evals()` | `Promise<`[`EvalStore`](evals.md#evalstore)`>` | Datasets, experiments, scores and feedback. Needs `@beavory/evals` |

## Vector stores

They implement [`VectorStore`](rag.md#vectorstore), which lists their methods. Besides the connection options, each takes `embedding` (required, an [`EmbeddingModel`](rag.md#embeddingmodel)), `collection` (default `"default"`) and `metadataSchema`, a Zod schema for the metadata.

### new LibsqlVectorStore()

```ts
import { LibsqlVectorStore } from "@beavory/libsql/vector";

new LibsqlVectorStore(options: LibsqlVectorStoreOptions)
```

### new PostgresqlVectorStore()

```ts
import { PostgresqlVectorStore } from "@beavory/postgresql/vector";

new PostgresqlVectorStore(options: PostgresqlVectorStoreOptions)
```

Needs the pgvector extension, and `pg_search` for keyword search. Adds [`searchNative()`](rag.md#searchnative).

### new MongoDBVectorStore()

```ts
import { MongoDBVectorStore } from "@beavory/mongodb/vector";

new MongoDBVectorStore(options: MongoDBVectorStoreOptions)
```

Needs a Search deployment for vector and keyword search. Adds [`searchNative()`](rag.md#searchnative).

## Related

- [Storage](storage.md)
- [libSQL](../integrations/libsql.md), [PostgreSQL](../integrations/postgresql.md) and [MongoDB](../integrations/mongodb.md) guides
