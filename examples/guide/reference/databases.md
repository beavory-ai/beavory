---
title: Databases
description: The storage plugins, backends, graph stores, eval stores and vector stores for libSQL, PostgreSQL and MongoDB.
---

# Databases

`@beavory/libsql`, `@beavory/postgresql` and `@beavory/mongodb` have the same four parts. You create the database connection and close it; Beavory creates its own tables, collections and indexes in it.

| Part | libSQL | PostgreSQL | MongoDB |
| --- | --- | --- | --- |
| Storage plugin | `LibsqlStoragePlugin` | `PostgresqlStoragePlugin` | `MongoDBStoragePlugin` |
| Storage backend | `createLibsqlBackend()` | `createPostgresqlBackend()` | `createMongoDBBackend()` |
| Graph store | `createLibsqlGraphStore()` | `createPostgresqlGraphStore()` | `createMongoDBGraphStore()` |
| Eval store | `createLibsqlEvalStore()` | `createPostgresqlEvalStore()` | `createMongoDBEvalStore()` |
| Vector store | `LibsqlVectorStore` | `PostgresqlVectorStore` | `MongoDBVectorStore` |

Graph stores are imported from the package's `/graph` entry, eval stores from `/evals` and vector stores from `/vector`.

## Usage example

```ts
import Database from "libsql";
import { Controller } from "@beavory/core";
import { LibsqlStoragePlugin } from "@beavory/libsql";

const database = new Database("./app.db");
const controller = new Controller({ id: "app", agent, plugins: [new LibsqlStoragePlugin({ database })] });
await controller.initialize();
```

## Connection options

Every class and function below takes the options of its database.

| Options | Field | Type | Default | Description |
| --- | --- | --- | --- | --- |
| `LibsqlStorageOptions` | `database` (required) | `libsql` `Database` | | Your open database. |
| | `namespace` | `string` | none | Prefix of the table names, to keep several applications in one database. |
| `PostgresqlStorageOptions` | `pool` (required) | `pg` `Pool` | | Your pool. |
| | `schema` | `string` | `"beavory"` | The PostgreSQL schema that holds the tables. |
| `MongoDBStorageOptions` | `database` (required) | `mongodb` `Db` | | Your database, on a deployment with transactions. |
| | `namespace` | `string` | none | Prefix of the collection names. |

## Storage plugins

Each registers its backend on the Controller, so Threads, messages and checkpoints are stored.

### new LibsqlStoragePlugin()

```ts
new LibsqlStoragePlugin(options: LibsqlStorageOptions)
```

### new PostgresqlStoragePlugin()

```ts
new PostgresqlStoragePlugin(options: PostgresqlStorageOptions)
```

### new MongoDBStoragePlugin()

```ts
new MongoDBStoragePlugin(options: MongoDBStorageOptions)
```

## Storage backends

The [`StorageBackend`](storage.md#storagebackend) that the plugin registers, for use without the plugin.

### createLibsqlBackend()

```ts
createLibsqlBackend(options: LibsqlStorageOptions): Promise<StorageBackend>
```

### createPostgresqlBackend()

```ts
createPostgresqlBackend(options: PostgresqlStorageOptions): Promise<StorageBackend>
```

### createMongoDBBackend()

```ts
createMongoDBBackend(options: MongoDBStorageOptions): Promise<StorageBackend>
```

## Graph stores

A [`GraphStore`](graph.md#graphstore) for graph runs. `close()` leaves your connection open.

### createLibsqlGraphStore()

```ts
import { createLibsqlGraphStore } from "@beavory/libsql/graph";

createLibsqlGraphStore(options: LibsqlStorageOptions): Promise<GraphStore>
```

### createPostgresqlGraphStore()

```ts
import { createPostgresqlGraphStore } from "@beavory/postgresql/graph";

createPostgresqlGraphStore(options: PostgresqlStorageOptions): Promise<GraphStore>
```

### createMongoDBGraphStore()

```ts
import { createMongoDBGraphStore } from "@beavory/mongodb/graph";

createMongoDBGraphStore(options: MongoDBStorageOptions): Promise<GraphStore>
```

## Eval stores

An [`EvalStore`](evals.md#evalstore) for datasets, experiments, scores of real runs and feedback. `close()` leaves your connection open.

### createLibsqlEvalStore()

```ts
import { createLibsqlEvalStore } from "@beavory/libsql/evals";

createLibsqlEvalStore(options: LibsqlStorageOptions): Promise<EvalStore>
```

### createPostgresqlEvalStore()

```ts
import { createPostgresqlEvalStore } from "@beavory/postgresql/evals";

createPostgresqlEvalStore(options: PostgresqlStorageOptions): Promise<EvalStore>
```

### createMongoDBEvalStore()

```ts
import { createMongoDBEvalStore } from "@beavory/mongodb/evals";

createMongoDBEvalStore(options: MongoDBStorageOptions): Promise<EvalStore>
```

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
