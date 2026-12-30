# @beavory/mongodb

MongoDB storage for Beavory using the native `mongodb` driver. Requires a replica
set or sharded MongoDB deployment supporting transactions; standalone servers are
rejected during setup. Repository CI is configured to test a MongoDB 8 replica set.

```ts
import { MongoClient } from "mongodb";
import { MongoDBStoragePlugin } from "@beavory/mongodb";

const client = new MongoClient(process.env.MONGODB_URL!, { maxPoolSize: 10 });
await client.connect();
const storage = new MongoDBStoragePlugin({
  database: client.db("my_agent"),
  namespace: "agent_state", // Optional collection prefix.
});
// Include storage in your Beavory plugins configuration.
// After Beavory shuts down, the application closes its client:
// await client.close();
```

`createMongoDBBackend(options)` exposes the same backend directly. The plugin
registers it with `beavory.storage.register`. Install `mongodb@^6.21.0` alongside
this package. The application selects the database and owns its MongoClient,
including TLS/pool configuration, connecting, and closing. Beavory never creates,
connects, or closes the client, including after initialization failures and plugin
disposal. Backend `close()` is idempotent and leaves your connection open; later
calls reject `Disposed`. Each transaction still ends
its own session. Stop Beavory operations before closing the application client.

The database contains collections with plain names, such as `threads` and `sessions`,
for sessions, plugin state, thread heads, checkpoints, version intervals and commit
receipts. An optional `namespace` prefixes every collection, including schema metadata:
`agent_state` uses `agent_state_threads` and `agent_state_schema`. Namespaces must match
`[A-Za-z_][A-Za-z0-9_]{0,62}`; an empty or invalid value is rejected. Each namespace has
independent data and schema metadata; changing it selects another set of collections
without migrating data. Messages and execution records are versioned individually;
unchanged messages are not copied into each checkpoint. Every message and record has its
own document, so a conversation can exceed MongoDB's 16 MiB document limit. Each
individual message, record, checkpoint metadata or plugin state must still fit that
native limit. Large commits are also subject to MongoDB transaction resource/time limits.

State, graph, evaluation and vector storage share your application's database, so a name can be
taken. Each kind of storage creates its collections, their indexes and a marker document
in the `schema` collection in one transaction, so all of them exist or none does. Opening
fails with `InvalidConfiguration`, names the collection and changes nothing when:

- a collection or view has a needed name and Beavory did not create it, even if it is empty;
- `schema` is empty or holds a document that is not Beavory's;
- the marker exists but one of the collections is missing;
- an index has the name of another one that Beavory needs.

The same holds for each vector collection and its document in `vector_collections`. Set
`namespace` to give Beavory's collections names of their own. Do not delete the marker
documents: without them Beavory refuses its own data.

To provision storage, open it once with a user who may create collections and indexes. Do
not create the collections yourself. Opening complete storage only reads, so afterwards a
user who may read and write data, list collections and list indexes is enough. A missing
index is created again; if a unique one cannot be built over duplicate values, opening
fails with `InvalidConfiguration` and names it. Several processes can open an empty
database at once.

Each commit is one snapshot transaction with majority acknowledgement. It writes only
the new messages, the changed records, the checkpoint, the Thread and a receipt, and reads
none of the messages it keeps, so its cost does not grow with the Thread. Its number of
commands does not depend on how many messages and records it writes. A repeated commit, or
a transaction that the driver runs again, returns the stored receipt. Lease
expiry uses server time. Lease documents retain monotonic fencing tokens after
release and purge. Thread coordination writes serialize commits, takeover,
session selection, fork-source validation and purge across clients.

Set `BEAVORY_TEST_MONGODB_URL` in the repository's ignored `.env.storage`, then run
`pnpm test:storage`. Tests skip explicitly without a URL. Each test creates and
drops only its generated `beavory_test_<uuid>` database. The database user needs
collection/index creation and database deletion privileges; the rollback test
also uses `collMod` on its generated collection. Never put credentials in tracked
files. No external Docker setup is required when using an existing replica set.

The marker holds the version of the physical schema (version 1). An unsupported
version fails with `InvalidConfiguration` and changes nothing. An interrupted first
opening leaves nothing behind.

The adapter separates connection access in `database.ts`, native transaction
lifecycle in `transaction.ts`, and schema setup in `schema.ts`. The backend factory
initializes state collections; vector-only use reuses connection/transaction helpers
without initializing state collections. `ownership.ts`, `versions.ts` and `queries.ts`
implement leases, history and paging; `backend.ts` wires the storage contract.
It follows the same logical storage rules as libSQL/PostgreSQL;
native collections and transactions implement those rules.

Use the typed `createRecords(backend.records)` facade for independent JSON entries
described by a `defineRecord` schema, or `beavory.storage.records` in a plugin after
Controller initialization. One
`records` collection stores entries separately from conversation versions
and checkpoints. Each append is an atomic document insert. See
[independent records](../../../examples/guide/integrations/storage.md)
for parameters, scope filtering, duplicate identity behavior and pagination.

## Graph runs

`@beavory/mongodb/graph` exports `createMongoDBGraphStore({ database, namespace? })`, a `GraphStore` for `@beavory/graph` (an optional peer dependency; install it explicitly). It creates `graph_runs`, `graph_steps` and `graph_agents` collections (prefixed by `namespace`) the first time it opens, with the same checks as state storage. The connection stays yours: `close()` does not close it, and later calls reject `Disposed`. See [Build workflows with graphs](../../../examples/guide/docs/graph/storage.md#use-a-graph-store).

## Evaluations

`@beavory/mongodb/evals` exports `createMongoDBEvalStore({ database, namespace? })`, an `EvalStore` for `@beavory/evals` (an optional peer dependency; install it explicitly). It creates `eval_datasets`, `eval_cases`, `eval_experiments`, `eval_results`, `eval_monitors` and `eval_run_scores` collections (prefixed by `namespace`) the first time it opens. It has the same checks as state storage. The connection stays yours: `close()` does not close it, and later calls reject `Disposed`. Only one process at a time can write to an experiment, and one can continue what another left. See [Test agents with evals](../../../examples/guide/docs/evals/index.md#keep-the-results).

## Independent vector storage

`MongoDBVectorStore` from `@beavory/mongodb/vector` stores Content/Chunk records
independently of Agent, Controller, Session and checkpoint storage. Install the
optional RAG peer explicitly; the root storage entry does not require it:

```sh
npm install @beavory/core @beavory/mongodb @beavory/rag mongodb
```

```ts
import { MongoClient } from "mongodb";
import { MongoDBVectorStore } from "@beavory/mongodb/vector";
import type { Chunk, EmbeddingModel } from "@beavory/rag";

async function saveAndSearch(chunks: Chunk[], embedding: EmbeddingModel) {
  const client = new MongoClient(process.env.MONGODB_URL!);
  try {
    await client.connect();
    const store = new MongoDBVectorStore({
      database: client.db("my_agent"),
      embedding,
      namespace: "app", // Optional collection prefix.
      collection: "handbook", // Optional, defaults to "default".
    });
    try {
      await store.insert(chunks);
      console.log(await store.info());
      console.log((await store.list({ limit: 20 })).items);
      return await store.searchNative("configuration Beavory", { topK: 5 });
    } finally {
      await store.close();
    }
  } finally {
    await client.close();
  }
}
```

Supply a native `Db` and embedding model. Namespace omission retains Beavory's
default naming; collection defaults to `"default"`. Configure TLS, pooling and
connection lifecycle on the application-owned MongoClient. Beavory never connects
or closes that client, including after initialization failure; `close()` only
invalidates the store facade: it is idempotent, and every other method then
rejects with `Disposed`. A replica set or sharded deployment supporting
transactions is required for atomic bulk insertion. Embedding calls run outside
transactions and transaction sessions are ended on success and failure.

`insert`, `info`, `get`, `list` and `delete` follow the shared RAG storage
contract. Inserts retain complete Content/Chunk data and original vectors,
generate UUIDs and UTC timestamps, and atomically save each batch. Model identity
is persisted per collection; dimensions are inferred from the first successful
insert, null beforehand and retained after deletion. Incompatible identity or
output rejects without automatic re-embedding. `get` returns a record or null.
`list` returns a page `{ items, nextCursor }` in insertion order, with `limit`
default 50 and maximum 200; pass `nextCursor` back as `cursor` for the next page
(null on the last). The cursor is opaque and marks the collection and the last
listed sequence, so inserts and deletes between pages never make a page skip or
repeat a record. A cursor that does not decode or comes from another collection
fails with `InvalidData`; malformed list, search and delete options, including a
`limit` outside 1-200, fail with `InvalidConfiguration`. Delete accepts IDs or a
nonempty filter and returns a deletion count.

`metadataSchema`, an optional zod schema whose output is a JSON object, types
the store's metadata and parses every content's metadata on insert, before the
model call. A failure writes nothing and throws `InvalidData` with
`details: { target: "metadata", index, issues }`. The schema output is what the
store saves, returns and builds filter tokens from.

Filters use exact source URI/page and top-level scalar metadata equality combined
with AND. Scalar types stay distinct, including null versus a missing key. No text
filter or MongoDB query operators are exposed. Beavory indexes canonical internal
filter tokens, so new metadata keys require no filter-field configuration or
index-definition changes. These tokens add storage overhead; values producing a
token over 32766 UTF-8 bytes reject with `InvalidData` before embedding rather than
silently disappearing from the search index. Original metadata is preserved.
Text, metadata keys and values, source values and queries holding U+0000 or a
lone surrogate also reject with `InvalidData` before the model call, with
`details: { target, issues, index }` naming no value. Embedding outputs longer
than 8192 dimensions, Vector Search's `numDimensions` maximum, reject with
`InvalidData` before anything is written.

### Vector and keyword search

All search methods take required nonblank query text and optional `{ topK,
filter }`; topK defaults to 5, is at most 1000, and filters restrict matches before topK. Results
contain `id`, `createdAt`, complete `content` and descending `score`, without vectors.

- `search(query, { topK?, scoreThreshold?, filter? }?)` embeds the query and uses
  native `$vectorSearch`. Unfiltered search is approximate (ANN) with
  `numCandidates` = min(10000, 20 × topK). It returns min(topK, matching records);
  only index lag right after a write can return fewer. Filtered search uses `exact: true` and
  ranks the matching subset exactly, which can cost more on large collections.
  MongoDB's cosine score [0, 1] is converted to shared cosine similarity [-1, 1];
  optional scoreThreshold is an inclusive minimum in [-1, 1].
- `searchBM25(query, { topK?, filter? }?)` uses MongoDB Search `$search` with an
  explicit BM25 similarity mapping. Scores are BM25 values, not cosine similarities.
- `searchNative(query, { topK?, filter? }?)` uses ordinary MongoDB `$text` and
  `textScore`, with language `none`. It requires no mongot or BM25 service and adds
  no stemming or language inference. Native textScore is not BM25 or cosine.

Both keyword methods treat plain literal terms as OR alternatives without exposing
query operators, make no embedding calls and accept no scoreThreshold. No matches
return []. Only insertion and vector search call the embedding model.

Vector Search and BM25 require a compatible Atlas deployment or a self-managed
MongoDB Search/mongot service provisioned by the developer. Beavory never installs
services or changes server configuration. Ordinary CRUD and native text search do
not require mongot. Beavory creates only its own collections and indexes, choosing
index names, dimensions and filter fields without application configuration.

Each search index is created lazily on its corresponding first search, including
the ordinary native text index. Vector/BM25 search-index creation and data visibility
are asynchronous. Each search checks queryable state: a building index rejects
with `InvalidState`, without a hidden wait loop. An incompatible existing index
definition rejects with `InvalidConfiguration`, without automatic replacement or
updates. Missing search-service errors propagate. Successful get/list can read
committed inserts immediately; search results may lag inserts/deletes even when
the index is queryable. Applications decide when to retry readiness errors.

Repository tests use `BEAVORY_TEST_MONGODB_URL` for ordinary replica-set storage and
native text tests, and optional `BEAVORY_TEST_MONGODB_SEARCH_URL` for a compatible
Search deployment. Skipped tests do not verify either backend. No live deployment
verification is claimed here.
