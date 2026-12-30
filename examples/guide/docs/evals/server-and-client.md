---
title: Server and client
description: "Manage datasets, start experiments and read results over HTTP."
---

# Server and client

Serve evals next to your agents, and a page, a script or another service can use them.

## Serve evals

Pass the `Evals` to `Beavory`, with the same agents:

```ts
import { Evals, MemoryEvalStore } from "@beavory/evals";
import { Beavory } from "@beavory/server";
import { support } from "./agent.ts";

const evals = new Evals({ store: new MemoryEvalStore(), agents: [support] });

export const beavory = new Beavory({ agents: [support], evals });
await beavory.listen();
```

An agent of a [Controller](../controller.md) works the same: `new Evals({ agents: [controller.agent], … })` beside `new Beavory({ controllers: [controller], evals })`.

Whoever may call these routes can start experiments, and those cost model calls. Protect them with [authentication](../server/auth.md); its `scope` keeps each user to their own datasets.

## Use them from the client

`client.evals` has the operations you know from your own process:

```ts
import { BeavoryClient } from "@beavory/client";

const client = new BeavoryClient({ baseURL: "http://127.0.0.1:4117" });

let experiment = await client.evals.experiments.start({ datasetId: "refunds", repeat: 3 });
while (experiment.status === "running") {
  await new Promise((resolve) => setTimeout(resolve, 2_000));
  experiment = await client.evals.experiments.get(experiment.id);
}
console.log(experiment.summary);
```

A few things differ from calling `Evals` directly:

| In your process | Over HTTP |
| --- | --- |
| `experiments.run()` waits for the end | There is no `run()`. It would hold a request open for minutes, so `start()` and read, as above |
| `monitor.run()` scores the runs of your users | There is no `run()`. It costs judge tokens, so your server calls it, on its own [schedule](monitor.md#score-real-runs) |
| `signal` cancels the experiment | `signal` only closes the request. Use `experiments.cancel(id)` |
| For an unknown id, `get()` gives `null`, `delete()` gives `false` and `results()` an empty page | They reject with 404 |
| Errors have their text | Errors of scorers, stores and real tools arrive without it. Your store keeps it |
| Pages have up to 200 items | `cases.list()` and `experiments.results()` give at most 20 at a time |

Scorers and `realTools` exist only in your code: no caller can make a tool run for real. `scorers.list()` tells which scorers a dataset may name, with the criteria of a judge but without your code.

## When the server stops

`beavory.shutdown()` stops running experiments. They end as `failed` with the code `Disposed`, and their finished results stay. It also stops a pass of `monitor.run()`; the next one goes on. With a [database store](index.md#keep-the-results), `experiments.continue(id)` runs the rest after the restart, if the agent, its scorers and `realTools` did not change.

For every route, see the [HTTP API](../../reference/http-api.md#evals).
