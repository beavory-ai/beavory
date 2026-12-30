# @beavory/postgresql

PostgreSQL storage for Beavory checkpoints, execution records, sessions, and
plugin-owned state. Uses the native `pg` driver and database transactions.

```sh
npm install @beavory/core @beavory/postgresql pg
npm install --save-dev @types/pg
```

```ts
import { Pool } from "pg";
import { PostgresqlStoragePlugin } from "@beavory/postgresql";

const pool = new Pool({
  connectionString: process.env.DATABASE_URL!,
  max: 10,
});
const storage = new PostgresqlStoragePlugin({
  pool,
  schema: "beavory", // default
});
// Add storage to your Beavory plugins alongside model and application plugins.
// After disposing Beavory and any other users of this pool:
await pool.end();
```

`createPostgresqlBackend({ pool, schema })` creates the same backend directly.
Your application owns the pool and must call `pool.end()` after all users finish.
Backend `close()`, plugin disposal, and initialization failure leave it open;
after `close()`, later backend calls reject `Disposed`.
Transactions release their borrowed clients on success and failure. Configure
connection strings, TLS, and other native driver settings when creating the pool.
`pg` and its TypeScript declarations are optional peers installed by your application.

The configured role needs permission to create the schema, tables, and indexes,
and to read and write them. Opening creates only what is missing and otherwise sends
no DDL, so it does not block running commits, and a role that may only use the tables
can open storage that another role created. Schema names must match `[a-zA-Z_][a-zA-Z0-9_]{0,62}`.
Use a separate schema per application or environment. Existing application tables
outside that schema are untouched. All backend instances for the same store must
use the same database and schema.

Each commit is one transaction and uses resource-scoped PostgreSQL advisory locks
to coordinate processes. It writes only the new messages, the changed records, the
checkpoint, the Thread and a receipt, and reads none of the messages it keeps, so its
cost does not grow with the Thread. Its number of statements does not depend on how
many messages and records it writes. A repeated commit returns the stored receipt.
Lease expiry uses PostgreSQL time; fencing tokens survive
release and thread purge. Message and execution changes use indexed revision
intervals, so unchanged history is not copied into each checkpoint. Reads that
hydrate multiple rows share a repeatable-read snapshot; single-statement reads run
directly on the pool.
Thread and Session scope filters use GIN indexes on the stored scope.

Run the repository's `pnpm test:storage` with `BEAVORY_TEST_POSTGRES_URL` in the
environment or ignored `.env.storage`. Tests create unique `beavory_test_*` schemas
and remove only those schemas. Database tests explicitly skip without the URL;
they require a real PostgreSQL server and schema creation privileges.

Tables and indexes have plain names inside the configured schema, for example
`threads`, `sessions` and the index `threads_page`. The schema may already hold tables
of your own, as `public` does. State, graph, evaluation and vector storage each check their names
before creating anything: either all of their tables exist with Beavory's columns, or
none does. When one of your tables, views, indexes, sequences or types has a needed
name, or one of Beavory's tables is missing, opening fails with `InvalidConfiguration`,
names it and changes nothing. Set `schema` to give Beavory a schema of its own.

The physical schema is versioned in `schema_metadata` (version 1). Creating what is
missing is serialized by an advisory lock per schema, shared by state, graph, evaluation and vector
storage; opening complete storage takes no such lock and works in a read-only session.
An unsupported version fails with `InvalidConfiguration` and changes nothing. Each backend versions its own physical layout independently
of the Beavory state contracts and npm package versions.

Source responsibilities match the libSQL and MongoDB adapters: `database.ts`
provides the borrowed connection, `transaction.ts` owns native transaction lifecycle,
and `schema.ts` initializes state storage when called by the backend factory.
State and vector stores reuse connection/transaction helpers. `ownership.ts` manages
leases, `versions.ts` stores history, `queries.ts` implements paging, and `backend.ts`
wires the storage contract.

Use the typed `createRecords(backend.records)` facade for independent JSON entries
described by a `defineRecord` schema, or `beavory.storage.records` in a plugin after
Controller initialization. One
`records` table in the configured schema stores these entries separately
from checkpoints.
See [independent records](../../../examples/guide/integrations/storage.md)
for parameters, scope filtering, duplicate identity behavior and pagination.
Core rejects U+0000 and lone Unicode surrogates in record data, as in all other
stored state, with `InvalidData` before PostgreSQL sees them.

## Graph runs

`@beavory/postgresql/graph` exports `createPostgresqlGraphStore({ pool, schema? })`, a `GraphStore` for `@beavory/graph` (an optional peer dependency; install it explicitly). It creates `graph_runs`, `graph_steps` and `graph_agents` in the configured schema the first time it opens. The connection stays yours: `close()` does not close it, and later calls reject `Disposed`. See [Build workflows with graphs](../../../examples/guide/docs/graph/storage.md#use-a-graph-store).

## Evaluations

`@beavory/postgresql/evals` exports `createPostgresqlEvalStore({ pool, schema? })`, an `EvalStore` for `@beavory/evals` (an optional peer dependency; install it explicitly). It creates `eval_datasets`, `eval_cases`, `eval_experiments`, `eval_results`, `eval_monitors` and `eval_run_scores` in the configured schema the first time it opens. The connection stays yours: `close()` does not close it, and later calls reject `Disposed`. Only one process at a time can write to an experiment, and one can continue what another left. See [Test agents with evals](../../../examples/guide/docs/evals/index.md#keep-the-results).

## Independent vector storage

`PostgresqlVectorStore` is available from `@beavory/postgresql/vector` independently
of checkpoint storage, Agent, Controller and Session. Install the optional RAG
peer explicitly; the package root remains usable without RAG:

```sh
npm install @beavory/core @beavory/postgresql @beavory/rag pg
npm install --save-dev @types/pg
```

A database administrator must install pgvector and enable it in the target
database with `CREATE EXTENSION vector;`. Beavory checks for the extension and
does not install it. The application role needs schema/table/index creation and
read/write permissions. Configure connection strings, TLS and pooling on `pg`:

```ts
import { Pool } from "pg";
import { PostgresqlVectorStore } from "@beavory/postgresql/vector";
import type { Chunk, EmbeddingModel } from "@beavory/rag";

async function saveAndSearch(chunks: Chunk[], embedding: EmbeddingModel) {
  const pool = new Pool({ connectionString: process.env.DATABASE_URL! });
  try {
    const store = new PostgresqlVectorStore({
      pool,
      embedding,
      schema: "beavory", // Optional, defaults to "beavory".
      collection: "handbook", // Optional, defaults to "default".
    });
    try {
      await store.insert(chunks);
      console.log(await store.info());
      return await store.search("How do I configure the application?", {
        topK: 5,
        filter: { metadata: { project: "handbook" } },
      });
    } finally {
      await store.close();
    }
  } finally {
    await pool.end();
  }
}
```

The constructor validates configuration synchronously. The first asynchronous
operation lazily initializes metadata, tables and indexes; connection or database
initialization errors reject that operation. `close()` only closes the store
facade: it is idempotent, and every other method then rejects with `Disposed`.
The borrowed pool stays open, including after initialization failure;
borrowed clients are released on success and failure.

`insert` accepts Content/Chunk arrays, calls `embedDocuments` outside the database
transaction and atomically saves the batch with generated UUIDs and UTC timestamps.
Complete content, source, metadata, position and original vectors are retained in
JSONB. Repeated inserts generate new records. `info()` returns collection name,
saved model identity and dimensions. Identity must match when reopening a collection;
dimensions remain null until its first successful insert and survive deletion.
Dimensions are inferred from actual model output, with no probe calls, automatic
re-embedding or conversion to another embedding model.

`metadataSchema`, an optional zod schema whose output is a JSON object, types the
store's metadata and parses every content's metadata on insert, before the model
call. A failure writes nothing and throws `InvalidData` with
`details: { target: "metadata", index, issues }`. The store saves and returns the
schema output.

`get(id)` returns a record or null. `list({ filter, limit, cursor })` returns a page
`{ items, nextCursor }` in insertion order, with `limit` default 50 and maximum 200;
pass `nextCursor` back as `cursor` for the next page (null on the last). The cursor
is opaque and marks the collection and the last listed sequence, so inserts and
deletes between pages never make a page skip or repeat a record. A cursor that does
not decode or comes from another collection fails with `InvalidData`; malformed
list, search and delete options, including a `limit` outside 1-200, fail with
`InvalidConfiguration`. `delete({ ids })` or
`delete({ filter })` returns a deletion count. Filters support exact source URI/page
and top-level scalar metadata equality, combined with AND; text filters are not
supported. Filter deletion requires a nonempty filter.

Text, metadata keys and values, source values and queries holding U+0000 or a
lone surrogate reject with `InvalidData` before the model call, with
`details: { target, issues }` naming no value (plus the content's `index` on insert); PostgreSQL could not store
them. A source value or top-level scalar metadata value whose filter token,
`canonicalJson([scope, key, value])`, exceeds 32766 UTF-8 bytes rejects the same
way: every Beavory vector store keeps MongoDB Search's term limit.

`search(query, options?)` requires nonblank question text. Options are `topK`
(default 5, at most 1000), `scoreThreshold` (inclusive cosine minimum from -1 to 1) and `filter`.
Results contain `id`, `createdAt`, complete `content` and descending cosine `score`,
without vectors. Empty collections return [] without an embedding call. Reads,
listing, deletion and info do not call the model. Insert/search validate output
dimensions; incompatible output rejects without automatic re-embedding.

Search uses native pgvector float32 vectors and a per-collection HNSW cosine index
created with the first successful insert, in the same transaction as dimensions
and records. Native HNSW `vector` indexes support at most 2000 dimensions; larger
outputs reject with `InvalidData` before anything is written, rather than selecting
halfvec or reducing dimensions. Original
vectors are retained separately for readback. Unfiltered search is approximate:
the index may change which records come back, not how many. HNSW returns at most
`hnsw.ef_search` rows (default 40), so Beavory raises `hnsw.ef_search` to `topK`
(never below 40, nor below a higher value your server or session already sets)
for that query's transaction only, with
`set_config(..., true)`; no session or global setting changes. Dead tuples can
still lower the count until vacuum removes them. Other server and index tuning
stays with the developer. See
[pgvector's result-count guidance](https://github.com/pgvector/pgvector#why-are-there-less-results-for-a-query-after-adding-an-hnsw-index).
Filtered search ranks the matching subset exactly before topK and may cost more
for broad filters. Scores are similarities, not relevance percentages.

Native driver/database errors propagate. No live remote deployment verification
is claimed. Vector storage adds no agent context injection or document lifecycle.

### Keyword search

`searchBM25(query, { topK?, filter? }?)` searches saved content using the
`pg_search` extension's BM25 ranking. An administrator must separately install
the extension on the PostgreSQL server and enable it in the target database
with `CREATE EXTENSION pg_search;`, following that extension's server setup
requirements. Beavory never installs extensions or changes server configuration.
This requirement is separate from pgvector: missing `pg_search` rejects only
`searchBM25`; CRUD, vector search and native keyword search remain available.

The first BM25 call creates its native index and backfills existing records.
Subsequent inserts/deletes are maintained by the native index. Initial indexing
can add latency and disk usage. The application role needs index creation
permissions. No embedding model is called for keyword search or indexing.

`searchNative(query, { topK?, filter? }?)` uses PostgreSQL's built-in text search
with explicit `simple` configuration and `ts_rank` ranking; it requires no BM25
extension. A GIN index supports native text lookup. It does not provide BM25
ranking, stemming or automatic language inference.

```ts
const bm25 = await store.searchBM25("configuration Beavory", {
  topK: 5,
  filter: { metadata: { project: "handbook" } },
});
const native = await store.searchNative("configuration Beavory", { topK: 5 });
```

Both methods require nonblank plain query text and treat literal terms as OR
alternatives, without exposing search operators. Options are optional: `topK`
defaults to 5, at most 1000, and source/metadata filters use the same AND rules as vector
search, applied before topK. No matches return []. Results contain `id`,
`createdAt`, complete `content` and descending `score`, without vectors. BM25
scores and native `ts_rank` scores are different ranking scales; neither is a
cosine similarity or a relevance percentage. Neither method accepts
`scoreThreshold`. Combining keyword and vector results remains application code.
