---
title: Evals overview
description: "Find out whether a change made your agent better or worse, without running its tools again: a first experiment, and every option."
---

# Evals overview

You change a prompt, a model or a tool, and try it on two questions. Both look better. Did the other two hundred get worse? `@beavory/evals` answers that: it runs your real agent on a list of saved questions, scores the answers, and compares them with the time before.

Four words are enough to read this section:

| Word | Meaning | Example |
| --- | --- | --- |
| Dataset | A list of cases for one agent | "refunds": 40 questions about refunds |
| Case | One question, the results its tools give, and what you expect | "Refund order 1042" must call `refund_order` |
| Scorer | Something that rates an answer | "polite", from 0 to 1 |
| Experiment | One run of the agent on every case of a dataset | Tuesday's prompt on "refunds" |

The agent runs as it does in your app, with its plugins and hooks. Its tools do not: they give the results saved on the case. A refund that is tested a hundred times is never paid.

## Quickstart

Install the packages:

```npm
npm install @beavory/core @beavory/evals @beavory/openai zod
```

The agent to test, with a tool you do not want to run in a test:

```ts
// agent.ts
import { Agent, createTool } from "@beavory/core";
import { OpenAIChat } from "@beavory/openai";
import { z } from "zod";

export const support = new Agent({
  id: "support",
  model: new OpenAIChat({ apiKey: process.env.OPENAI_API_KEY!, model: process.env.OPENAI_MODEL! }),
  instructions: "You help customers of a shop. Say what you did, with the order number.",
  tools: {
    refund_order: createTool({
      name: "refund_order",
      description: "Refund an amount of an order, in dollars",
      inputSchema: z.object({ orderId: z.number(), amount: z.number() }),
      execute: async ({ orderId, amount }) => {
        await fetch(`https://shop.example.com/orders/${orderId}/refund`, { method: "POST", body: JSON.stringify({ amount }) });
        return { refunded: amount };
      },
    }),
  },
});
```

A dataset with one case, and an experiment:

```ts
// evals.ts
import { Evals, MemoryEvalStore } from "@beavory/evals";
import { support } from "./agent.ts";

const evals = new Evals({ store: new MemoryEvalStore(), agents: [support] });

await evals.datasets.create({ id: "refunds", agentId: "support" });
await evals.cases.create({
  datasetId: "refunds",
  input: "Please refund the 20 dollars of order 1042.",
  // What the tool gives, instead of running.
  toolResults: [{ tool: "refund_order", arguments: { orderId: 1042, amount: 20 }, output: { refunded: 20 } }],
  // What a good run does.
  expected: {
    calls: [{ tool: "refund_order", arguments: { orderId: 1042, amount: 20 } }],
    includes: ["1042"],
  },
});

const experiment = await evals.experiments.run({ datasetId: "refunds", repeat: 3 });
const { passed, failed, errors, waiting } = experiment.summary;
console.log(experiment.status, { passed, failed, errors, waiting });
```

Run it with `node --env-file=.env evals.ts`. When all three repetitions refund the right amount and name the order, it prints:

```text
completed { passed: 3, failed: 0, errors: 0, waiting: 0 }
```

The model was called for real, three times over. The shop was not.

## What happens to each case

Each result ends with one of four statuses:

| Status | Meaning | What to do |
| --- | --- | --- |
| `passed` | Everything in `expected` holds, and no scorer failed it | Nothing |
| `failed` | An expectation does not hold, or a scorer failed it | Read `checks` and `scores` |
| `waiting` | The agent called a tool in a way the case has no result for | [Answer it](#when-a-result-is-missing) |
| `error` | The agent or a scorer broke, for example because the model provider was busy | Read `error`, then [run it again](#when-a-result-broke) |

```ts
const { items } = await evals.experiments.results(experiment.id, { status: "failed" });
for (const { caseId, text, checks, scores } of items)
  console.log(caseId, text, checks.filter((check) => !check.passed), scores);
```

Lists come in pages: `results()` gives 50 at a time, or up to 200 with `limit`. When `nextCursor` is not `null`, pass it as `cursor` to get the next page.

A case with nothing to check passes when the agent reached its end. `summary.unchecked` counts those, so that a full score of empty cases does not fool you.

## When a result is missing

A model that got better may take another way: it looks up the order before it refunds. Your case has no result for that call. Failing it would punish the better answer, and running the tool could change real data, so the result waits and tells you what it needs:

```ts
const { items } = await evals.experiments.results(experiment.id, { status: "waiting" });
const [result] = items;
if (result) {
  console.log(result.waitingFor);
  // [{ kind: "tool", tool: "refund_order", arguments: { orderId: 1042, amount: 15 } }]

  await evals.experiments.answer(experiment.id, {
    resultId: result.id,
    answers: [{ tool: "refund_order", arguments: { orderId: 1042, amount: 15 }, output: { refunded: 15 } }],
  });
}
```

Your answer is kept on the case, so the next experiment does not ask again. The result goes on from where it stopped: the agent's model answers are not paid for a second time, as long as it sends the same request. Model calls of a plugin or a judge are.

`answer()` resolves with the running experiment. While it runs, another `answer()` rejects with `EvalConflict`, so wait until its `status` is no longer `running`.

To answer many results at once, change the cases and go on with everything that waits. `cases.update()` replaces the whole list, so include the results that are there:

```ts
const evalCase = await evals.cases.get(caseId);
if (evalCase) {
  await evals.cases.update(caseId, {
    toolResults: [...evalCase.toolResults, { tool: "refund_order", anyArguments: true, output: { ok: true } }],
  });
}
await evals.experiments.continue(experiment.id);
```

## When a result broke

A busy model provider can break 3 results of 200. Run only those again:

```ts
await evals.experiments.continue(experiment.id);
```

The other 197 stay as they are and cost nothing. `summary.usage` keeps the tokens of the broken tries, because you paid for them. An error in your own code comes back until you fix it. If the fix changes the agent's instructions or tool definitions, start a new experiment.

`answer()` also continues the experiment, so it runs broken results again too.

## Tools that run for real

A tool that only reads, such as a search in your docs, may run. Name it, per agent:

```ts
const evals = new Evals({
  store: new MemoryEvalStore(),
  agents: [support],
  realTools: { support: ["search_docs"] },
});
```

A tool named here always runs: results saved for it on a case are not used. Never name a tool that writes, sends or pays: a result that was in progress when the process crashed runs again, and its real tools with it.

Hooks and plugins always run. A hook that writes to your database does so in an experiment too. The experiment itself writes no thread, run or checkpoint into the agent's storage.

## Options

`new Evals(options)`:

| Option | Meaning |
| --- | --- |
| `store` | Where datasets and results are kept. See [Keep the results](#keep-the-results) |
| `agents` | The agents that datasets may test |
| `scorers` | [Scorers](scoring.md) that datasets may name |
| `realTools` | By agent id: tools that run for real. None by default |

`experiments.run(options)` and `experiments.start(options)`:

| Option | Default | Meaning |
| --- | --- | --- |
| `datasetId` | required | The dataset |
| `repeat` | 1 | How often each case runs, at most 1000. The same question gets different answers, so 3 to 5 tell more than 1 |
| `concurrency` | 4 | How many cases run at a time, at most 100. Lower it when your provider limits requests |
| `model`, `modelOptions` | the agent's | Try [another model](compare.md) |
| `instructions` | the agent's | Try [another prompt](compare.md#try-another-prompt) |
| `scope` | none | Finds only a dataset that matches it |
| `signal` | none | Cancels the experiment |

`run()` resolves when nothing is left to do, or when all that is left waits for you. `start()` resolves at once; read the experiment with `experiments.get(id)`, and stop it with `experiments.cancel(id)`. A cancelled experiment keeps its finished results and cannot continue.

## Keep the results

`MemoryEvalStore` forgets everything when the process ends. To compare today with last week, use a database, on a connection of your own:

```npm
npm install @beavory/libsql libsql@0.5.29
```

```ts
import { createLibsqlEvalStore } from "@beavory/libsql/evals";
import Database from "libsql";

const evals = new Evals({
  store: await createLibsqlEvalStore({ database: new Database("./evals.db") }),
  agents: [support],
});
```

| Database | Store |
| --- | --- |
| libSQL | `createLibsqlEvalStore({ database })` from `@beavory/libsql/evals` |
| PostgreSQL | `createPostgresqlEvalStore({ pool })` from `@beavory/postgresql/evals` |
| MongoDB | `createMongoDBEvalStore({ database })` from `@beavory/mongodb/evals` |

For another database, implement `EvalStore` and check it with [the shared tests](../../reference/evals.md#evalstoreconformance).

If the process crashes, finished results stay. `experiments.continue(id)` runs the rest, once the 5 minutes ended during which the experiment belongs to the old process.

## In this section

| Page | What it covers |
| --- | --- |
| [Datasets and cases](datasets.md) | Write cases, or make them from what your users really asked |
| [Scoring](scoring.md) | Compare, ask a judge model, or write your own scorer |
| [Compare and CI](compare.md) | See what got worse, and stop a pull request that breaks the agent |
| [Monitor and feedback](monitor.md) | Score what the agent answers to real users, and take their 👍 and 👎 |
| [Server and client](server-and-client.md) | Use evals over HTTP |

For every type, method and error, see the [Evals reference](../../reference/evals.md).
