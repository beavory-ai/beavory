---
title: Monitor and feedback
description: "Score what your agent answers to real users, and keep what they thought of it."
---

# Monitor and feedback

An experiment tests the questions you thought of. Your users ask others. This page shows two ways to learn how the agent does with them:

| Way | Who scores | Costs |
| --- | --- | --- |
| [Scorers on real runs](#score-real-runs) | The same [scorers](scoring.md) as in experiments | The judge's tokens |
| [Feedback](#take-feedback) | Your users, with 👍 and 👎 | Nothing |

Both need the agent's runs to be stored, so the agent must belong to a [Controller](../controller.md).

## Score real runs

`monitor.run()` makes one pass: it scores the runs that ended since the last pass, and stops. Beavory never calls it by itself, because a judge costs money. You decide how often, for example with a timer beside your server:

```ts
// server.ts
import { Controller } from "@beavory/core";
import { defineScorer, Evals } from "@beavory/evals";
import { LibsqlStoragePlugin } from "@beavory/libsql";
import { createLibsqlEvalStore } from "@beavory/libsql/evals";
import { Beavory } from "@beavory/server";
import Database from "libsql";
import { support } from "./agent.ts";

const database = new Database("./support.db");
const controller = new Controller({ id: "support-desk", agent: support, plugins: [new LibsqlStoragePlugin({ database })] });
const short = defineScorer({ id: "short", score: ({ text }) => text.length < 1_000 });
const evals = new Evals({ store: await createLibsqlEvalStore({ database }), agents: [support], scorers: [short] });
const beavory = new Beavory({ controllers: [controller], evals });

const EVERY_MS = 10 * 60_000;
setInterval(async () => {
  try {
    const pass = await evals.monitor.run({ agentId: "support", scorers: ["short"] });
    console.log(pass); // { scored: 12, errors: 0, remaining: 0 }
  } catch (error) {
    console.error("The next pass goes on", error);
  }
}, EVERY_MS);

await beavory.listen();
```

A cron job that runs a script with the same database works too.

- **Your users wait for nothing.** The pass reads stored runs. It calls no agent, tool or hook again.
- **Each run is scored once per scorer**, also after a restart or a crash. When several servers have the timer, one works and the others get `remaining: null`. After a crash, the monitor is free again within 5 minutes.
- **The first pass starts from now.** To score older runs too, give it `since: "2026-12-01"`. Later passes go on where the last one stopped, and do not use `since`.
- **Only runs with an answer count**: those that completed or were stopped. A run that waits for an approval is scored once it ended.
- **A scorer that broke is tried again** in the next two passes. After that its error is stored in place of a score.

### Keep the cost low

| Option | Default | Meaning |
| --- | --- | --- |
| `sample` | 1 | The share of the runs to score. `0.1` scores about one in ten |
| `limit` | 100 | How many runs one pass scores at most, up to 1000. The rest is `remaining`, for the next pass |
| `concurrency` | 4 | How many runs are scored at a time, up to 100 |
| `scope` | none | Scores only runs that match it, such as those of one customer. Each scope goes on from its own position |
| `signal` | none | Stops the pass |

When you change `scorers`, the new list applies to the runs from then on.

A real run has no expectations: `expected` is empty, and a scorer that needs it should return `null`.

## Take feedback

Your page shows the buttons. It sends the click with the [client](server-and-client.md#use-them-from-the-client), and the `streamId` of the answer:

```ts
import { BeavoryClient } from "@beavory/client";

const client = new BeavoryClient({ baseURL: "http://127.0.0.1:4117" });
const answer = await client.getAgent("support").generate("Where is my order?");

// 👎, with what the user wrote
await client.evals.feedback.create({ streamId: answer.streamId, score: 0, comment: "This is the wrong order" });
```

A Session gives the `streamId` in the receipt of `followUp()`. Without a Beavory server, call `evals.feedback.create()` in your own backend, with the same input.

- `score` goes from 0, bad, to 1, good, so stars work as well. From 0.5 on the feedback counts as passed.
- Each run keeps one feedback. When the user changes their mind, the new one replaces the old one.
- With [authentication](../server/auth.md) and its `scope`, users can rate only their own runs. Any other run gives `StreamNotFound`.

## Read the scores

Start with the days. A bad day after a release is what you are looking for:

```ts
const days = await evals.monitor.summary({ agentId: "support" });
console.log(days.at(-1)); // the newest day comes last
// { day: "2026-12-30", scorer: "short", count: 40, average: 0.95, failed: 2, errors: 0 }
```

It covers the last 30 days, or those from `since` on, the oldest first. Days are in UTC, and count when a run started. Feedback has `scorer: null`.

Then look at the runs that failed:

```ts
const { items } = await evals.monitor.scores({ agentId: "support", passed: false });
for (const { streamId, scorer, score, reason } of items) console.log(streamId, scorer ?? "feedback", score, reason);
```

For feedback only, pass `scorer: null`. For everything about one run, pass its `streamId`.

A bad answer makes a good test. Turn the run into a [case](datasets.md), so that the next prompt has to get it right:

```ts
await evals.cases.createFromRun({ datasetId: "refunds", streamId });
```

## What is stored

A score holds the ids of the run, the number, the reason and the judge's tokens. The question and the answer stay where they are, in the agent's storage. A judge's reason or a user's comment may quote them, though. So when you delete a user's conversation, delete its scores too:

```ts
await evals.monitor.delete({ streamId });
```

Delete the Thread first. A run that is still stored can be scored again by a pass that is at work.

For every option and field, see the [Evals reference](../../reference/evals.md#monitor).
