# @beavory/libsql

The root entry provides state/checkpoint storage and does not require or install
RAG. Vector storage, vector search and BM25 are exported only from
`@beavory/libsql/vector`. To use that entry, explicitly install its optional peer:

```sh
npm install @beavory/core @beavory/libsql @beavory/rag libsql@0.5.29
```

`@beavory/rag` supplies the vector contracts and BeavoryRagError. It is an optional
peer dependency, not an automatically installed dependency; importing `/vector`
without it fails. State-only users install `@beavory/libsql` and `libsql@0.5.29` and import
from its root. The driver is an optional peer installed explicitly by consumers
and a development dependency for tests. Core is required at runtime through a
compatible peer dependency, shared with the application.

## Graph runs

`@beavory/libsql/graph` exports `createLibsqlGraphStore({ database, namespace? })`, a `GraphStore` for `@beavory/graph` (an optional peer dependency; install it explicitly). It creates `graph_runs`, `graph_steps` and `graph_agents` (prefixed by `namespace`) the first time it opens. The connection stays yours: `close()` does not close it, and later calls reject `Disposed`. See [Build workflows with graphs](../../../examples/guide/docs/graph/storage.md#use-a-graph-store).

## Evaluations

`@beavory/libsql/evals` exports `createLibsqlEvalStore({ database, namespace? })`, an `EvalStore` for `@beavory/evals` (an optional peer dependency; install it explicitly). It creates `eval_datasets`, `eval_cases`, `eval_experiments`, `eval_progress`, `eval_results`, `eval_monitors` and `eval_run_scores` (prefixed by `namespace`) the first time it opens. The connection stays yours: `close()` does not close it, and later calls reject `Disposed`. Only one process at a time can write to an experiment, and one can continue what another left. See [Test agents with evals](../../../examples/guide/docs/evals/index.md#keep-the-results).

## Independent vector storage

`LibsqlVectorStore` embeds and stores content independently from agent state.
It needs no Controller, storage plugin or extension. The entire
package uses the same synchronous `libsql` driver for state and vectors.

```ts
import Database from "libsql";
import { LibsqlVectorStore } from "@beavory/libsql/vector";
import { OpenAIEmbedding } from "@beavory/openai";

const embedding = new OpenAIEmbedding({
  apiKey: process.env.OPENAI_API_KEY,
  model: "text-embedding-3-small",
});

const database = new Database("./vectors.db");
try {
  const store = new LibsqlVectorStore({
    database,
    collection: "handbook", // Optional; defaults to "default".
    embedding, // Configure the model once; dimensions come from its output.
  });
  try {
    const ids = await store.insert(chunks);
    const page = await store.list({ filter: { metadata: { project: "handbook" } }, limit: 20 });
    const first = page.items[0];
    if (first) {
      console.log(await store.get(first.id));
      await store.delete({ ids: [first.id] });
    }
    console.log(ids);
  } finally {
    await store.close();
  }
} finally {
  database.close();
}
```

`insert(contents)` accepts a readonly Content[] or Chunk[] from `@beavory/rag`.
The store validates/copies content, then calls the supplied model's
`embedDocuments()` once and associates returned vectors by input order. It keeps
text, format, source, metadata and chunk position; only the adapter decides what
to send to the provider. Outputs must contain one finite nonzero vector per input,
all with the same dimensions. Empty arrays insert nothing and make no model call.
Provider calls run outside the database transaction; saved rows and both indexes
commit atomically after validation. Provider errors retain their identity.

Pass `metadataSchema`, a zod schema whose output is a JSON object, to type the
store's metadata (`insert` takes the schema input; records, results and filters
use its output) and to parse every content's metadata on insert, before the
model call. A failure writes nothing and throws `InvalidData` with
`details: { target: "metadata", index, issues }`; issues name paths, never
values. The store saves the schema output and does not parse stored records
again on read.

Each saved record is `{ id, createdAt, content, vector }`. IDs are generated UUIDs;
createdAt is an automatic ISO 8601 UTC insertion time. Neither may be supplied by
the caller. Insert returns IDs in input order; ignoring them does not lose access
to records. List/get return persisted IDs and dates after restart. Re-inserting
the same content creates new records, not updates.

`list(options?)` returns a page `{ items, nextCursor }` of up to `limit` records
(default 50, maximum 200), ordered by insertion sequence. Pass `nextCursor` back
as `cursor` for the next page; it is null on the last page. The cursor is opaque
and marks the collection and the last listed record, so inserts and deletes
between calls never make a page skip or repeat a record. A cursor that does not
decode or comes from another collection fails with `InvalidData`; a `limit`
outside 1-200 and other malformed list, search or delete options fail with
`InvalidConfiguration`.
`get(id)` returns one record or null, always within the selected collection.

List and delete share a filter. All specified conditions must match:

```ts
const page = await store.list({
  filter: {
    source: { uri: "file:///manual.pdf", page: 3 }, // Exact matches.
    metadata: { project: "handbook", active: true }, // Exact top-level JSON scalars.
  },
});
const count = await store.delete({ filter: { source: { uri: "file:///manual.pdf" } } });
```

Metadata is optional for finding/removing data: source filters and persisted
IDs work without inventing application metadata. Metadata filter values support
string, finite number, boolean and null (null matches a present null, not a missing
key). Nested metadata filters and query operators are not supported. Filters use
bound parameters. Text filtering is not supported. Empty filters/conditions
are rejected. Omit filter to list all records, within the page limit.

`delete({ids})` or `delete({filter})` permanently deletes matching records and
returns a count. Exactly one selector is required; empty ID arrays and empty
filters are rejected. Duplicate IDs count each deleted row once.

The store creates `vector_models`, `vector_collections`, `vectors` and a native
vector table/index for each collection. The same database/namespace/collection
shares data. Collections are logical groups within a namespace, not schemas.
Namespaces isolate tables, indexes and metadata. Existing collection model
identity/dimensions cannot be silently changed. State and vectors may borrow
the same database; closing either handle leaves the native database open.

Constructor validation/model identity conflicts throw BeavoryRagError with code
InvalidConfiguration. Invalid content, vectors, queries or selectors reject with
InvalidData, including a provider returning incompatible dimensions or more than
65536 dimensions, libSQL's maximum. Text, metadata keys and values, source values
and queries holding U+0000 or a lone surrogate reject with InvalidData before the
model call, with `details: { target, issues }` naming no value (plus the content's `index` on insert). So does a
source value or top-level scalar metadata value whose filter token,
`canonicalJson([scope, key, value])`, exceeds 32766 UTF-8 bytes: libSQL could
store it, but every Beavory vector store keeps MongoDB Search's term limit. After
`close()` every other method rejects with Disposed; close is idempotent.
Use `BeavoryRagError.isInstance(error)` from `@beavory/rag` or the parent BeavoryError
guard. Native SQLite/I/O errors retain their identity; transaction failures roll
back without replacing the original error. No automatic retries.

libSQL work is synchronous internally even though methods return promises; large
batches and index builds can block the event loop. Each collection gets its own
native cosine vector index, updated atomically with insert/delete. Opening a
collection builds a missing index over saved records without changing their IDs,
dates or content. Existing indexes are reused. Original vectors remain JSON for
exact readback; the index stores a float32 representation. Insert/query validation
rejects magnitudes that overflow or underflow the native cosine norm calculation
with `InvalidData`; vectors are never automatically normalized or rewritten.
This includes subnormal norm products, which have too little float32 precision.
Finite cosine scores are bounded to [-1, 1] before applying scoreThreshold.
Search also rejects nonfinite similarity scores from damaged or legacy indexes.
Index settings use engine defaults; building large or high-dimensional indexes
can be expensive.

`info()` returns `{ collection, model, dimensions }`. The model is a captured
readonly `embedding.ref` (`providerId`, `modelId`, optional `connectionId`) saved
once per collection. Dimensions are null until the first successful nonempty
insert; they are inferred from actual output and retained even after deleting
all records. No constructor/empty-collection probe calls are made. Another handle
can initialize dimensions; each operation checks committed collection metadata.
Opening with a different ref fails. Legacy collections without a stored model
identity are rejected, not adopted, rewritten, deleted or re-embedded. The store
cannot prove embedding-space compatibility beyond declared identity and actual
dimensions; provider-side revisions/config changes remain the developer's concern.

### Vector search

Pass question text; the store calls its configured model's `embedQuery()` once
and searches the selected collection:

```ts
const results = await store.search("How do I configure Beavory?", {
  topK: 5,
  scoreThreshold: 0.7, // Optional inclusive minimum cosine similarity.
  filter: { metadata: { project: "handbook" } }, // Optional source/metadata.
});
// Or await store.search("How do I configure Beavory?"); options are optional.
for (const result of results) {
  console.log(result.id, result.createdAt, result.score, result.content);
}
```

`topK` is optional (default 5) and must be a positive safe integer of at most 1000. Search returns
up to that many `{ id, createdAt, content, score }` items, or [] for an empty
collection. Content retains source, metadata and chunk position; vectors are not
returned. The query must be nonblank text without U+0000 or lone surrogates (InvalidData). Returned query vectors must match the
saved dimensions, contain finite numbers and have nonzero direction. Empty
collections return [] without calling the model. Raw vectors are not accepted.

Without a filter, search uses the float32 native cosine index (`vector_top_k`), which is
approximate and does not guarantee exact global nearest neighbors. Results are
sorted by descending cosine similarity (`score = 1 - cosine distance`, larger is
nearer, typically -1 to 1, not a relevance percentage). Floating-point rounding
can slightly exceed those bounds. Equal scores do not promise stable candidate
selection. This method does not run keyword search, rerank or put content into
agent context. Native engine errors propagate.

`scoreThreshold` is optional, finite and between -1 and 1. It includes scores
equal to the threshold; omitted means no threshold (negative scores are retained).
`filter` uses the same nonempty source/metadata equality conditions as list/delete,
combined with AND. Text filtering is not supported. Filters restrict the records
before topK is chosen; scores below the threshold are excluded, possibly leaving [].
libSQL's ANN function cannot prefilter arbitrary metadata, so filtered searches
score matching rows exactly using the stored float32 embeddings, then sort and
limit. They do not postfilter only the global topK, and do not use the ANN index
for candidate selection. Broad filters can therefore scan many rows and block
the event loop longer. There is no implicit oversampling or new index tuning.

### BM25 text search

Search the text of saved chunks without embedding the question:

```ts
const results = await store.searchBM25("configuration Beavory", {
  topK: 5,
  filter: { metadata: { project: "handbook" } },
});
// Or await store.searchBM25("configuration Beavory");
for (const result of results) console.log(result.score, result.content);
```

The query is required nonblank plain text without U+0000 or lone surrogates. Options are optional; `topK` defaults
to 5 and must be a positive safe integer of at most 1000. `filter` supports the same nonempty
source/metadata equality conditions as list/delete (AND), applied before topK.
There is no `scoreThreshold`: BM25 is not on the cosine similarity scale.

`searchBM25` uses native FTS5 `bm25()`, not a Beavory ranking algorithm. Returns
`{ id, createdAt, content, score }[]` with original provenance, without vectors;
score is `-bm25()` so larger means better. It is not normalized to 0..1 or a
percentage and cannot be compared directly with vector scores. Results are
ordered by descending score, then insertion sequence; no matches returns [].

Whitespace-separated query segments are quoted literal phrases joined with OR,
so a document can match any segment. Quotes, operators such as NOT, column syntax
and wildcard characters are treated as input text, not FTS commands. The default
FTS5 unicode61 tokenizer handles case/punctuation/diacritics inside segments;
there is no language-specific segmentation, stemming or custom tokenizer option.
Punctuation-only queries with no searchable tokens return [].
There is no `searchNative()` on libSQL: FTS5 is its native text search, and
`searchBM25` already uses it.

Each collection has its own FTS5 table and BM25 corpus statistics. Filters
restrict results, not the collection statistics used to compute BM25. The text
index stores content.text and shares record sequence IDs with saved records;
insert/delete update text and vector indexes atomically. Opening an older
collection populates a missing text index without rewriting saved records.
Index creation/backfill is synchronous and adds disk space/startup cost for large
collections. No automatic document re-reading, hybrid fusion or reranking.

`close()` marks the store closed without closing the borrowed database. Close
the native database after all users finish. The current driver
can retain file handles on Windows after close, preventing immediate file deletion
until resources/processes release them. Database native error classes/codes are
those of libSQL (for example SQLITE_BUSY), not node:sqlite's ERR_SQLITE_ERROR.

## State and checkpoints

Local libSQL persistence for Beavory's state and checkpoint contracts.
Requires Node 24.22.1 or newer and a supported native `libsql` driver binary.

```sh
npm install @beavory/core @beavory/libsql libsql@0.5.29
```

```ts
import Database from "libsql";
import { LibsqlStoragePlugin } from "@beavory/libsql";

const database = new Database("./state.db");
const storage = new LibsqlStoragePlugin({ database, namespace: "app" });
// Include storage in new Controller({ id, agent, plugins: [storage, ...] }).
// After disposing the Controller, call database.close().
```

Core owns state/checkpoint behavior; this plugin supplies physical persistence.
Choose the backend before Controller initialization. Scope filters bind queries
to application-selected metadata; applications own authentication and authorization.

This backend uses synchronous database
operations and is a reference implementation, not a server throughput claim.

Configure RAM (`new Database(":memory:")`), local files, remote authentication
and embedded replicas on the native database. Call native `sync()` directly;
Beavory provides no sync wrapper. Live remote deployments have not been verified.
The application owns and closes the database, including after initialization
failure. Backend `close()` leaves your connection open; later calls reject `Disposed`.
On Windows (x64), the native driver `libsql` 0.5.29 can end the whole process with an
access violation when many databases are open and are closed together: in our
runs often with 20 or 40, once with 10, never with 6 or fewer. Open few, or close
each when you no longer need it.
Beavory does not override `journal_mode`, `synchronous` or `busy_timeout`; foreign keys
are enabled for data integrity.

## Write-ahead logging (WAL)

Beavory commits several times in a turn, and with SQLite's default journal each commit
waits for the disk more than once. For a local file, WAL makes this cheaper.
Beavory does not set it, because the database is yours; set it before you create the
backend:

```ts
import Database from "libsql";
import { createLibsqlBackend } from "@beavory/libsql";

const database = new Database("app.db");
database.exec("PRAGMA journal_mode=WAL");
// Optional, faster still. Read the trade-off below.
database.exec("PRAGMA synchronous=NORMAL");
const backend = await createLibsqlBackend({ database });
```

Median time per turn on one Windows laptop, with a model that answers at once
([`benchmark/storage-writes.mjs`](https://github.com/beavory-ai/beavory/blob/main/benchmark/storage-writes.mjs)):

| Setting | Plain turn | Turn with one tool |
| --- | ---: | ---: |
| Default | 22.9 ms | 45.7 ms |
| WAL | 8.9 ms | 19.1 ms |
| WAL and `synchronous=NORMAL` | 6.2 ms | 13.6 ms |

These are medians of three runs on the performance cores of the processor only. In
seven more runs without that, a turn with one tool took 46-50 ms by default in four
and 202-280 ms in three; with WAL 19-22 ms in five and 81-83 ms in two; with WAL and
NORMAL 13-14 ms in four and 22-27 ms in three. Run the script on your own machine.

What you accept with WAL:

- SQLite keeps two more files beside the database, `app.db-wal` and `app.db-shm`.
  Do not delete them, and do not copy only `app.db` while the database is open:
  the last commits can still be in `app.db-wal`.
- All processes that use the file must run on one machine. WAL does not work on a
  network file system.
- SQLite moves the `-wal` file back into the database from time to time (by default
  at about 1,000 pages), so one commit now and then takes longer. A read transaction
  that stays open stops this, and the `-wal` file keeps growing.
- `journal_mode=WAL` is stored in the file and stays on. `synchronous` belongs to the
  connection: set it each time you open the database.

With WAL alone, a finished commit survives a power cut. With `synchronous=NORMAL`,
the last commits can be lost when the power fails or the operating system crashes.
The database stays intact, but the Thread is back at an earlier checkpoint, so a tool
that ran after that checkpoint can run again on `recover`. A crash of only your
process loses nothing with either setting.

This is an early 0.x release. See the
[repository](https://github.com/beavory-ai/beavory) for usage and contracts.

## Schema v1

The current layout is schema v1, recorded in the namespaced `schema`
metadata table without writing global `PRAGMA user_version`. The first opening
creates all tables of state, graph, evaluation or vector storage in one transaction; a later
one keeps the data. There is no migration. Without `namespace` the names are plain:
`threads`, `sessions`, `messages` and so on. `namespace: "app"` creates
`app_threads`, for example, and prefixes all tables and indexes.
If one of your own tables, views or indexes already has a name Beavory needs, opening
state, graph, evaluation or vector storage fails with `InvalidConfiguration`, names it and
changes nothing; set `namespace` to resolve it. The tables of
one storage count as Beavory's only when all of them exist with the columns Beavory
creates, so a database that lost one of them is refused too. Namespaces must match
`[a-z_][a-z0-9_]{0,62}`; empty or invalid values are rejected, and so are `sqlite`
and names starting with `sqlite_`, which SQLite reserves.

Messages and trace records have revision intervals instead of one copy per
checkpoint. Public checkpoints still hydrate complete logical history. A commit is
one transaction that writes only what changed: new messages, changed records, the
checkpoint, the Thread and a receipt, so it does not grow with the history.
Repeating a commit returns its receipt; the fingerprint stored with the receipt
rejects other content under the same commit ID. Session selection writes use transactional CAS.
There is no `agents` table.

History and record pages use bounded SQL queries and indexed parent/date/ID
columns. Arbitrary scalar scope keys are bound JSON predicates and may require
scanning candidates; there is no automatic index per scope key. SQLite uses
synchronous operations, so large writes can still block the Node event loop.

Delete remains soft. Purge is explicit, guarded by ownership and retained fork
lineage, and never removes plugin-owned tables. Plugins needing independent job
claims or scheduling indexes own their database/schema and migrations; the core
state API exposes JSON state, not raw SQL access.

Lease fencing counters survive purge. A stale lease cannot regain ownership when
the same thread ID and owner token are reused. A commit checks ownership again after
writing; a lease that expired meanwhile rolls back the whole commit.

See the [storage guide](../../../examples/guide/integrations/storage.md) for persistent conversations
and restoring a Session after restart.

Independent JSON records are available through the typed `createRecords(backend.records)`
facade or `beavory.storage.records` after Controller initialization, each namespace
typed by a `defineRecord` schema. They use one
`records` table and do not require a Session/Thread or become checkpoint
state. See [independent records](../../../examples/guide/integrations/storage.md)
for parameters, scope filtering and cursor pagination.
