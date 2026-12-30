---
title: Compare and CI
description: "See which cases got worse after a change, whether the difference is more than chance, and stop a pull request that breaks the agent."
---

# Compare and CI

One experiment tells you how good the agent is. Two tell you whether your change helped.

## Compare two experiments

Try another model on the same dataset:

```ts
import { OpenAIChat } from "@beavory/openai";

const before = await evals.experiments.run({ datasetId: "refunds", repeat: 3 });
const after = await evals.experiments.run({
  datasetId: "refunds",
  repeat: 3,
  model: new OpenAIChat({ apiKey: process.env.OPENAI_API_KEY!, model: process.env.OTHER_MODEL! }),
});

const comparison = await evals.experiments.compare(before.id, after.id);
console.log(comparison.criteria);
// [{ criterion: "passed", baseline: 0.95, experiment: 0.85, verdict: "unclear" }, …]
console.log(comparison.worse); // the ids of the cases that pass less often than before
```

### Try another prompt

Give the experiment other `instructions`. The agent in your app keeps its own, so you can try three prompts without touching its code:

```ts
const own = await evals.experiments.run({ datasetId: "refunds", repeat: 3 });
const prompts = [
  "You help customers of a shop. Apologise first, then say what you did, with the order number.",
  "You help customers of a shop. Answer in one sentence, with the order number.",
];
for (const instructions of prompts) {
  const { id, summary } = await evals.experiments.run({ datasetId: "refunds", repeat: 3, instructions });
  const { criteria, worse } = await evals.experiments.compare(own.id, id);
  console.log(instructions, summary.passed, criteria, worse);
}
```

They replace all of the agent's own instructions. What plugins and hooks add to a request stays. When you found a better prompt, write it into the agent yourself: an experiment changes nothing there.

A prompt that you tune on a few cases can become good at just those. Before you use it, try it on a second dataset with other questions.

### Try other tools

To compare tools, keep the results [in a database](index.md#keep-the-results), run an experiment, change the agent and run another. `experiments.list({ datasetId })` gives them newest first.

## Read the verdict

Ask a model the same question twice and you get two answers. So 95% against 85% may mean nothing. The verdict says whether it does:

| Verdict | Meaning |
| --- | --- |
| `better`, `worse` | Chance alone would give such a difference in at most 5 of 100 comparisons |
| `unclear` | It could be chance. Add cases, or raise `repeat` |
| `null` | The two cannot be compared, because the scorer's `min`, or the judge's model or criteria changed. For `passed`, also when a scorer was added or removed |

With fewer than six cases that differ, the verdict is always `unclear`: there is too little to tell. Look at `worse` then, and read those cases.

A comparison looks at each case against itself. Cases it cannot match, or only in part, are listed, not hidden:

| Field | Cases that |
| --- | --- |
| `changed` | have another input, context or `expected` than before |
| `added`, `removed` | only one side has |
| `unfinished` | wait, broke or are missing on one side. They are compared by their other results, if both sides have any |

The code of your own scorer cannot be compared. Give it another `id` when you change it.

`usage` and `durationMs` show what the change costs in tokens and time. They are totals: divide them by `results` when the two sides ran a different number.

## Run evals in CI

In CI, keep the cases in your repository and run them as a test. This file fails when any case does:

```ts
// test/refunds.eval.test.ts
import { Evals, MemoryEvalStore } from "@beavory/evals";
import { expect, it } from "vitest";
import { support } from "../agent.ts";

const cases = [
  {
    id: "simple",
    input: "Please refund the 20 dollars of order 1042.",
    toolResults: [{ tool: "refund_order", anyArguments: true as const, output: { refunded: 20 } }],
    expected: { calls: [{ tool: "refund_order", arguments: { orderId: 1042, amount: 20 } }] },
  },
  {
    id: "no-order",
    input: "I want a refund.",
    expected: { notCalls: ["refund_order"] },
  },
];

it("handles refunds", async () => {
  const evals = new Evals({ store: new MemoryEvalStore(), agents: [support] });
  await evals.datasets.create({ id: "refunds", agentId: "support" });
  for (const evalCase of cases) await evals.cases.create({ datasetId: "refunds", ...evalCase });

  const experiment = await evals.experiments.run({ datasetId: "refunds", repeat: 3 });
  const { items } = await evals.experiments.results(experiment.id);
  const bad = items.filter(({ status }) => status !== "passed");
  expect(bad.map(({ caseId, status, text, checks, waitingFor, error }) => ({ caseId, status, text, checks, waitingFor, error }))).toEqual([]);
  // results() gives one page; the summary counts them all.
  expect(experiment.summary.passed).toBe(experiment.summary.total);
}, 120_000);
```

It calls the real model, so it needs a key and costs tokens on every run. Two ways to keep that low: run it only when the agent's files change, or once a day.

Asking for every repetition to pass is strict. When a model gets a hard case right nine times out of ten, set a limit instead:

```ts
const { passed, total } = experiment.summary;
expect(passed / total).toBeGreaterThanOrEqual(0.9);
```

To test your code without paying for a model, use a [`MockModel`](../../reference/testing.md) in ordinary tests. Evals are for what only the real model can show.
