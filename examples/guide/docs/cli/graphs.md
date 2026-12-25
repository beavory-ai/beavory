---
title: Run graphs
description: "List, draw, run, resume and recover graphs from the terminal."
---

# Run graphs

`beavory graph` works with the graphs your project registers, so you can try one without writing a script for it.

## Set up graph commands

`beavory graph` runs the graphs your project registers. It needs a `src/index.ts` whose default export is a `Beavory` runtime:

```sh
npm install @beavory/graph @beavory/server
```

```ts
// src/index.ts
import { Beavory } from "@beavory/server";
import { createLibsqlGraphStore } from "@beavory/libsql/graph";
import Database from "libsql";
import { reviewGraph } from "./graphs/review.js";

const database = new Database("./graphs.db");

export default new Beavory({
  graphs: [{ graph: reviewGraph, store: await createLibsqlGraphStore({ database }) }],
});
```

This example keeps runs in a libSQL file (install `@beavory/libsql libsql@0.5.29`), so that `resume` and `runs` can find them; the [store section](#memory-and-database-stores) explains why. You can register Agents and Controllers in the same runtime and serve it over HTTP as well; see [Server](../server/index.md).

How a graph command runs:

- Run it from the project root. It loads `.env` from the current folder if there is one, then imports `src/index.ts` directly from source. You do not need to build first, and relative `.js` imports resolve to the `.ts` files.
- It uses the `@beavory/server` and `@beavory/graph` installed in your project, not copies of its own. If one is missing, it tells you which to install.
- The graph runs in that process, so Agent nodes make real model requests.
- When the command finishes, it calls `beavory.shutdown()` and exits, even if a database connection is still open.

### List and draw

```sh
npx @beavory/cli graph list
```

```text
review  prepare, finish
```

Each line is a graph ID and its node names. With no graphs registered, it prints `No graphs registered.`.

```sh
npx @beavory/cli graph draw review
npx @beavory/cli graph draw review -o review.mmd
```

`draw` prints the graph as a Mermaid flowchart, or writes it to the file and prints `Wrote review.mmd`. Paste the text into a Mermaid viewer to see the nodes and edges.

### Run

Pass the input state as JSON with `--input`, or from a file with `--input-file`; exactly one of them is required:

```sh
npx @beavory/cli graph run review --input '{"topic":"pricing"}'
```

The CLI prints the run ID, each step with the nodes it runs, and each node as it finishes. A completed run ends with the final state:

```text
run 5ef4538c-bc03-4fee-ade1-7737fa033091
step 0: prepare
  prepare done
step 1: finish
  finish done
completed
{
  "topic": "pricing",
  "summary": "Finished pricing"
}
```

A node that calls `ctx.progress(value)` adds a line such as `  write progress {"words":3}`. A failed run prints `failed: <code>: <message>` and exits with status 1; a run stopped by Ctrl+C or a stop signal is stored as `cancelled`, prints `cancelled: <reason>` and exits with status 1 too, and so does a run that reached the step limit, with `stopped: GraphStepLimit`. Input that does not fit the graph's state is rejected before the run starts, with the reason, such as `beavory: Unknown state field: bad`.

### Resume a paused run

When a node waits for a person, the run suspends. Take a `publish` graph whose `write` node drafts a post and whose `approve` node waits for `{ approved: boolean }`; [Graphs](../graph/index.md) shows how a node waits. Its run prints each pending interrupt with its ID and payload, and the command that answers it:

```text
run ee35eea5-f5b5-4338-aaa1-f680b6ee8e7e
step 0: write
  write done
step 1: approve
suspended ee35eea5-f5b5-4338-aaa1-f680b6ee8e7e
  1:approve  {"draft":"Post about pricing"}
Resume with: beavory graph resume publish ee35eea5-f5b5-4338-aaa1-f680b6ee8e7e --answer '<json>'
```

Answer with JSON that matches the interruption's response schema:

```sh
npx @beavory/cli graph resume publish ee35eea5-f5b5-4338-aaa1-f680b6ee8e7e --answer '{"approved":true}'
```

The run continues from where it paused, prints the same kind of progress and ends with its state. With one pending interrupt, `--answer` goes to it. A resume must answer every pending interrupt, so when several are pending, pass one object keyed by interrupt ID, such as `--answer '{"1:approve":{"approved":true},"1:legal":{"approved":false}}'`. `--interrupt <id>` names the interrupt the answer is for; it is accepted only when that interrupt is the only one pending, and with several pending the CLI refuses it (`This run has several interrupts (...) and a resume answers them all`), because a resume cannot leave some unanswered. A run that is no longer suspended is rejected, for example `beavory: Run ... is completed, not suspended`.

### Retry a failed run or recover a crashed one

A run that failed, for example because a service a node calls was down, can be retried from the step that failed. A run whose process died, for example killed in the middle of a node, stays `running`; once its 5-minute lease expires, it can be continued the same way, from the step after its last stored one:

```sh
npx @beavory/cli graph recover publish ee35eea5-f5b5-4338-aaa1-f680b6ee8e7e
```

It prints like `run`. A run whose lease is still live, or that completed, stopped or was cancelled, is rejected with `GraphRunConflict`; see [Recover a failed or crashed run](../../reference/graph.md#recover-a-failed-or-crashed-run).

### List runs

```sh
npx @beavory/cli graph runs publish
npx @beavory/cli graph runs publish --status suspended
npx @beavory/cli graph runs publish --limit 20 --cursor <cursor>
```

```text
ee35eea5-f5b5-4338-aaa1-f680b6ee8e7e  suspended  2026-12-18T08:53:46.010Z
```

Each line is a run ID, its status and when it was created, newest created first. `--status` filters by `running`, `suspended`, `completed`, `stopped`, `failed` or `cancelled`. `--limit` sets the page size (1 to 200). When there are more runs, the last line is `Next cursor: <cursor>`; pass that value as `--cursor` to print the next page. A cursor belongs to one graph and one `--status`: repeat the same `--status` with it, or the CLI rejects it with `Cursor belongs to another query`. `--limit` may change between pages.

### Memory and database stores

Every graph command starts a new process and ends it when it finishes. A `MemoryGraphStore` keeps runs in that process, so they are gone when `run` returns. `run` works with any store, but `resume`, `recover` and `runs` need runs that outlive the process. With a memory store, the CLI says so:

```text
This graph uses MemoryGraphStore, so its runs end with the process. Register a persistent GraphStore to resume, recover or list runs from the CLI.
```

Register a database store for any graph you want to resume from the CLI: `createLibsqlGraphStore`, `createPostgresqlGraphStore` or `createMongoDBGraphStore`, from the `/graph` entry of each database package. See [Graphs](../graph/index.md) and the [graph store reference](../../reference/graph.md#database-stores).
