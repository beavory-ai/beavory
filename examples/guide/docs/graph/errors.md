---
title: Errors and retries
description: "What happens when a node fails, and how to retry a failed run."
---

# Errors and retries

A node can fail like any other code. The graph tells you which one it was and keeps what the steps before it did.

```mermaid
%% A node that catches its error lets a route pick a fallback; one that does not ends the run as failed, and a stored run can be recovered.
flowchart TD
  problem["Something goes wrong in a node"] --> caught["Does the node catch it?"]
  caught -->|"yes"| write["It writes the error to the state"]
  write --> fallback["A route picks a fallback node"]
  caught -->|"no"| failed(["The run ends as failed"])
  failed -->|"stored run"| recover["recover runs that step again"]
```

## Handle failures

A failure while the run executes does not reject `run()`: it resolves with `status: "failed"`, and the outcome's `error` says why. The error keeps the `step` it happened in, the `node` when a node caused it, and the thrown error as `details.cause`:

```ts
import { END, Graph, last } from "@beavory/graph";
import { z } from "zod";

const AFTER_FETCH = ["store", END] as const;

const sync = new Graph({ id: "sync", state: { rows: last(z.number().optional()) } })
  .node("fetch", async () => {
    throw new Error("database is down");
  })
  .node("store", () => ({}))
  .start("fetch")
  .edge("fetch", (s) => (s.rows ? "store" : END), AFTER_FETCH)
  .edge("store", END);

const outcome = await sync.run({});
if (outcome.status === "failed") {
  console.error(outcome.error?.code, outcome.error?.message, outcome.error?.details?.node);
  // GraphNodeFailed Node fetch failed fetch
}
```

| What happened | `error.code` | Details |
| --- | --- | --- |
| A node throws | `GraphNodeFailed` | `node`; the thrown error is `cause`. Other nodes of the step are aborted. |
| A route throws | `GraphNodeFailed` | `node` is the route's source node, `phase` is `"route"`, the thrown error is `cause`. |
| A `reduce()` function throws | `GraphNodeFailed` | `phase` is `"merge"`, the thrown error is `cause`. |
| An interruption's `resolve` throws | `GraphNodeFailed` | `node`; the thrown error is `cause`. |
| A route returns a target outside its list | `GraphUnknownNode` | `node`; the message names the target. |
| A route returns a Promise | A plain `TypeError` | TypeScript rejects an `async` route; at run time the Promise is not a target. |
| An update is not an object, writes an unknown field, fails a field's schema, or a `reduce()` result is not JSON | `InvalidData` | `target` `"update"`, `node`, `issues`. |
| `ctx.progress()` or `ctx.suspend()` got a value its schema rejects, and the node did not catch it | `InvalidData` | `target` `"progress"` or `"payload"`, `node`, `issues`. |
| Two nodes write one `last()` field in one step | `GraphStateConflict` | `field` and `nodes`. |
| A run ends while a fan-in waits | `GraphJoinIncomplete` | |
| A node suspends with an interruption the graph did not register | `GraphInvalid` | `node`. |

Two ends are not failures, as for an Agent: the run reaching `maxSteps` is `stopped` with `reason` `"GraphStepLimit"`, and the `signal` aborting is `cancelled` with `reason` set to a string reason, else `"Cancelled"` (an `Error` reason records `"Cancelled"` too). Both have `error: null`.

Each graph error and `InvalidData` error here also has `details.step`. `details.issues` lists paths and expectations, never the values themselves.

`run()` rejects, and `stream()` throws, only when nothing ran or the run could not be stored. `stream()` throws when you call it, except that a resume by `runId` and a failing storage throw while you iterate:

- invalid wiring or `maxSteps` (`GraphInvalid`), input (`InvalidData`, `target` `"input"`), context (`InvalidData`, `target` `"context"`) or options (`InvalidConfiguration`);
- a resume whose answers or checkpoint are rejected; see [Wait for a person](suspend-and-resume.md#wait-for-a-person). For a resume by `runId`, the stored run is read when iteration starts, so these errors come on the first iteration;
- a `signal` that was already aborted: core's `Cancelled`, and nothing is created or claimed;
- a storage that fails: before `graph.started` when it cannot create or claim the run, or after it when a step write fails or it refuses the outcome even as `failed`.

The graph never retries by itself. A stored run that failed can be retried with [`{ recover }`](storage.md#give-the-graph-a-storage), as an Agent retries a failed execution. To recover from an expected failure within the run, handle it inside the node and write the outcome to state, so a route can send the run to a fallback:

```ts
import type { NodeContext } from "@beavory/graph";

const PRICES_URL = "https://example.com/prices";
const MAX_ATTEMPTS = 3;

export async function fetchPrices(_state: unknown, ctx: NodeContext): Promise<{ prices?: number[]; error?: string }> {
  for (let attempt = 1; ; attempt++) {
    try {
      const response = await fetch(PRICES_URL, { signal: ctx.signal });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      return { prices: (await response.json()) as number[] };
    } catch (error) {
      if (ctx.signal.aborted || attempt === MAX_ATTEMPTS) return { error: String(error) };
    }
  }
}
```

A route can then return `"fallback"` when `error` is set. Throw only for failures that should stop the whole run.
