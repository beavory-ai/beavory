# @beavory/evals

Find out whether a change of the prompt, the model or a tool made your agent better or worse, without refunding, sending or deleting anything again.

- **Datasets.** A dataset holds cases for one agent: an input, saved tool results and what you expect.
- **Experiments.** An experiment runs your real agent, with its plugins and hooks, on every case. Tools give their saved results; no tool runs for real unless your code names it.
- **Scoring.** Compare with what you expect, ask a judge model, or write your own function.
- **Comparing.** See which cases got worse, and whether the difference is more than chance.
- **Monitoring.** Score what the agent answers to real users, and keep their feedback.

The [Evals guide](../../examples/guide/docs/evals/index.md) explains each step with examples; the [reference](../../examples/guide/reference/evals.md) lists every type and method.

## Install

Requires Node.js >=24.22.1:

```sh
npm install @beavory/core @beavory/evals @beavory/openai zod
```

## Run an experiment

```ts
import { Agent, createTool } from "@beavory/core";
import { defineScorer, Evals, judge } from "@beavory/evals";
import { OpenAIChat } from "@beavory/openai";
import { z } from "zod";

const support = new Agent({
  id: "support",
  model: new OpenAIChat({ model: "gpt-5-mini" }),
  instructions: "You help customers of a shop.",
  tools: {
    refund_order: createTool({
      name: "refund_order",
      description: "Refund an order",
      inputSchema: z.object({ orderId: z.number(), amount: z.number() }),
      execute: (order) => refund(order),
    }),
  },
});

const polite = judge({ id: "polite", model: new OpenAIChat({ model: "gpt-5" }), criteria: "Polite; apologises when something went wrong.", min: 0.8 });
const refundLimit = defineScorer({
  id: "refund-limit",
  score: ({ tools }) => tools.every((call) => call.toolName !== "refund_order" || Number(call.arguments.amount) <= 500),
});

const evals = new Evals({ agents: [support], scorers: [polite, refundLimit] });

await evals.datasets.create({ id: "refunds", agentId: "support", scorers: ["polite", "refund-limit"] });
await evals.cases.create({
  datasetId: "refunds",
  input: "Refund the 20 dollars of order 1042",
  toolResults: [{ tool: "refund_order", arguments: { orderId: 1042, amount: 20 }, output: { ok: true } }],
  expected: { calls: [{ tool: "refund_order", arguments: { orderId: 1042, amount: 20 } }], includes: ["1042"] },
});

const experiment = await evals.experiments.run({ datasetId: "refunds", repeat: 3 });
console.log(experiment.status, experiment.summary);
```

`run` resolves when nothing is left to do, or when all that is left waits for you. `start` takes the same options and resolves at once with the running experiment; read it again with `experiments.get(id)`.

| Option | Meaning |
|---|---|
| `datasetId` | the dataset |
| `model`, `modelOptions` | another model than the agent's own |
| `instructions` | another prompt than the agent's own, to try one without changing the agent |
| `repeat` | how often each case runs, 1 by default, at most 1000. Models vary, so 3 to 5 tell more |
| `concurrency` | how many cases run at a time, 4 by default, at most 100 |
| `scope` | finds only a dataset that matches it. The agent runs in the dataset's own scope |
| `signal` | cancels the experiment |

In a Vitest file: `expect(experiment.summary.failed + experiment.summary.errors + experiment.summary.waiting).toBe(0)`.

## A case

| Field | Meaning |
|---|---|
| `input` | text or messages |
| `context` | checked by the agent's `contextSchema` when the case runs |
| `toolResults` | `{ tool, arguments, output }`, or `error` in place of `output`. `anyArguments: true` in place of `arguments` fits every call. Several results for equal calls are given in order, and the last one repeats |
| `approvals` | `{ interruption, tool, arguments, value }`: the answer to an approval. It fits only equal arguments, so a yes for order 1042 never approves order 1043. Several answers to equal questions are given in order, and the last one repeats |
| `expected` | `includes`, `excludes`: texts, compared without case. `calls`: tool calls, with `callsInOrder` when their order matters. `notCalls`: tools it must not call. `answer`: a model answer for a judge or your own scorer; nothing else compares it |
| `metadata` | your own JSON, which scorers receive |

A tool that Code Mode calls is named by its path there, such as `shop.refund`.

`evals.cases.createFromRun({ datasetId, streamId })` makes a case from a stored run of the agent, with the conversation before it, its tool results and its approvals. It leaves `expected` empty, because the run may have been wrong. It copies what your customer wrote and what your tools returned into the dataset. Code Mode stores the results of a script's calls only when the script can pause for an approval; the case asks for the others when it first runs.

## When a result is missing

The agent may call a tool in a way the case has no result for. That is a question, not a failure: the result is `waiting` and says what it needs. Your answer is kept on the case, and the result goes on from there. Model answers it already has are not paid for again, as long as the agent sends the same request.

```ts
const { items } = await evals.experiments.results(experiment.id, { status: "waiting" });
console.log(items[0]!.waitingFor); // [{ kind: "tool", tool: "refund_order", arguments: { orderId: 7, amount: 5 } }]
await evals.experiments.answer(experiment.id, {
  resultId: items[0]!.id,
  answers: [{ tool: "refund_order", arguments: { orderId: 7, amount: 5 }, output: { ok: true } }],
});
```

`answer` resolves with the running experiment, and rejects with `EvalConflict` while it runs. `experiments.continue(id)` does the same after you changed cases yourself, or after a crash: it runs only what has no result, a waiting or a broken one. So when the model provider was busy for 3 of 200 cases, `continue` pays for those 3. A crashed experiment can be taken over once its lease of 5 minutes ended. Both refuse with `EvalChanged` when the agent's instructions or tools, its scorers or `realTools` changed: start a new experiment then. An adapter that the agent cannot find again by its name must be passed again as `model`.

## Tools that run for real

```ts
new Evals({ agents: [support], realTools: { support: ["search_docs"] } });
```

A tool named here always runs, and results saved for it are not used. Keep `realTools` to tools that only read. A result that was in progress when the process crashed runs again, and its real tools with it.

Only tools and the agent's own model calls are answered or recorded. Hooks and plugins run as always: a hook that writes to your database does so in an experiment too. An experiment writes no thread, run or checkpoint into the agent's storage.

## Scoring

A scorer returns a number from 0 to 1, a boolean, `{ score, reason }`, or `null` when it does not apply. With `min`, a lower score fails the result; without it a number is information only. `false` always fails.

`judge` asks a model for a score and a reason. Use another model than the one you test: models tend to prefer their own answers, and longer ones. A judge can be wrong, so read some of its reasons before you trust its number.

A result is `passed` when everything expected holds and no scorer failed it, otherwise `failed`. It is `error` when the agent or a scorer broke. A case with nothing to check passes when the agent reached its end; `summary.unchecked` counts those.

## Compare

```ts
const comparison = await evals.experiments.compare(baseline.id, experiment.id);
console.log(comparison.criteria); // [{ criterion: "passed", baseline: 1, experiment: 0.85, verdict: "unclear" }, …]
console.log(comparison.worse);    // the cases that pass less often than before
```

The verdict is `better` or `worse` only when chance alone would give such a difference in at most 5 of 100 comparisons (a two-sided sign-flip test on the differences per case), otherwise `unclear`. With fewer than six cases that differ it is always `unclear`; look at `worse` then. It is `null` when the scorer's `min`, or the judge's model or criteria changed. The code of your own scorer cannot be compared, so give it another id when you change it.

Cases are compared only where input, context and `expected` are the same. Cases that are not are listed as `changed`, `added`, `removed` or `unfinished`, which also names cases where only some repetitions broke or wait.

## Real runs and feedback

```ts
const pass = await evals.monitor.run({ agentId: "support", scorers: ["polite"], sample: 0.1 });
console.log(pass); // { scored: 12, errors: 0, remaining: 0 }

await evals.feedback.create({ streamId, score: 0, comment: "Wrong order" });
const { items } = await evals.monitor.scores({ agentId: "support", passed: false });
```

`monitor.run` scores the runs that the agent's Controller stored since the last pass. Each gets one score per scorer, also when several servers call it. Call it from a timer or a cron job of your own: judges cost tokens. The first pass starts from now unless you give `since`. It runs no agent, tool or hook again. A scorer that broke is tried in three passes. A failed run counts when it is recovered within a day.

`feedback.create` keeps one opinion per run, from 0 to 1. `monitor.scores`, `monitor.summary` (per day) and `monitor.delete` read and delete both. Scores hold ids, not the conversation, but a judge's reason may quote it. Before you let browsers send feedback, let normal users call only that route: the others can start experiments. See [Monitor and feedback](../../examples/guide/docs/evals/monitor.md).

## Over HTTP

Register it with the same agents, and `@beavory/server` serves it under `/api/evals` and `@beavory/client` as `client.evals`:

```ts
export default new Beavory({ agents: [support], evals });
```

```ts
let experiment = await client.evals.experiments.start({ datasetId: "refunds", repeat: 3 });
while (experiment.status === "running") {
  await new Promise((resolve) => setTimeout(resolve, 2_000));
  experiment = await client.evals.experiments.get(experiment.id);
}
```

The client has the same operations with the same inputs, except:

- There is no `run`: it would hold a request open for minutes. Start the experiment and read it until it ended or waits.
- There is no `monitor.run`: call it on your server.
- `signal` only closes the request. `experiments.cancel(id)` stops the experiment.
- An unknown id rejects with 404, also where `get` gives `null` and `delete` gives `false` in your process.
- `realTools` and scorers exist only in your code. Errors of scorers, of the storage and of real tools arrive without their text; your storage keeps it. `messages` hold what the model saw, which includes a failed tool's error.
- `cases.list` and `experiments.results` give at most 20 at a time.

Whoever may call these routes can start experiments, which cost model calls. Protect them with `server.auth`; its `scope` keeps each user to their own datasets. When the server shuts down, running experiments stop as `failed` with the code `Disposed`, and `continue` takes them up again.

## Limits

- A saved output is parsed by the tool's `outputSchema` again. A schema that transforms its value transforms it twice.
- A case has at most 1 million characters.
- An image or another result that is not data or text cannot be saved.
- A result of more than 4 million characters loses its messages and the arguments and outputs of its tools. If it waits, it starts from the beginning when it continues, so its model calls and real tools run again.
- `arguments` are compared as the model wrote them. A default that your `inputSchema` fills in is not part of them.
- `createFromRun` copies a tool message as the model saw it. A `tool.result` hook that changes messages changes it again.
- Streams of the judge or of a plugin's own model calls are neither recorded nor replayed, so they are paid again when a result continues.

## Storage

Without `storage`, everything is forgotten when the process stops. To keep it, use a database, on a connection of your own:

```ts
import { PostgresqlStorage } from "@beavory/postgresql";

new Evals({ storage: new PostgresqlStorage({ pool }), agents: [support] });
```

`LibsqlStorage` from `@beavory/libsql` and `MongoDBStorage` from `@beavory/mongodb` work the same. An `Evals` registered on `new Beavory({ storage, evals })` uses that storage and needs none of its own. See [Storage](../../examples/guide/docs/storage.md#choose-storage).

To write your own, implement `EvalStorage`: its one method `evals()` returns an `EvalStore`, the same one to every caller. For each write, read the record, apply the rule for the write (`prepareEvalCase`, `claimEvalExperiment`, `saveEvalResult` and so on, exported from `@beavory/evals`) and store what it returns in one transaction. Page with `evalBinding`, `evalAfter` and `evalPage`. Check it with the shared suite, which needs `vitest`:

```ts
import { evalStoreConformance } from "@beavory/evals/testing";

evalStoreConformance("my storage", () => new MyStorage().evals());
```

## Errors

`BeavoryEvalError` with a `code`: `EvalDatasetNotFound`, `EvalCaseNotFound`, `EvalExperimentNotFound`, `EvalResultNotFound`, `EvalConflict` (another process holds the experiment, or it is in the wrong state) and `EvalChanged`. Bad options are core's `InvalidConfiguration` and bad data its `InvalidData`, both before any model call.
