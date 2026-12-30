---
title: Evals
description: Every export of @beavory/evals and @beavory/evals/testing, including Evals, datasets, cases, experiments, scorers, monitor, feedback, comparisons, stores and error codes.
---

# Evals

`@beavory/evals` runs an Agent on saved cases, scores the results and compares experiments. It also scores real runs and keeps the feedback of users. An [`Evals`](#evals-class) holds the storage, the Agents and the scorers. `@beavory/evals/testing` holds the store conformance suite. The [Evals guide](../docs/evals/index.md) explains it with examples.

## Usage example

```ts
import { Agent } from "@beavory/core";
import { MockModel } from "@beavory/core/testing";
import { defineScorer, Evals } from "@beavory/evals";

const agent = new Agent({ id: "greeter", model: new MockModel([{ text: "Hello, Ada!" }]) });
const short = defineScorer({ id: "short", score: ({ text }) => text.length < 100 });
const evals = new Evals({ agents: [agent], scorers: [short] });

await evals.datasets.create({ id: "greetings", agentId: "greeter", scorers: ["short"] });
await evals.cases.create({ datasetId: "greetings", input: "I am Ada", expected: { includes: ["Ada"] } });
const experiment = await evals.experiments.run({ datasetId: "greetings" });
console.log(experiment.status, experiment.summary.passed); // "completed" 1
```

## Entry points

| Entry | Contents |
| --- | --- |
| `@beavory/evals` | Everything on this page except `evalStoreConformance`. Peer dependencies: `@beavory/core`, `zod`. |
| `@beavory/evals/testing` | [`evalStoreConformance`](#evalstoreconformance). Needs `vitest`, an optional peer dependency. |

## Evals class

```ts
new Evals(options: EvalsOptions)
```

| Name | Type | Default | Description |
| --- | --- | --- | --- |
| `storage` | [`EvalStorage`](#evalstorage) or [`MemoryStorage`](storage.md#memorystorage) | the one of its `Beavory`, else memory | Where everything is kept. See [Choose storage](../docs/storage.md#choose-storage). |
| `agents` | `readonly Agent[]` | required | The Agents that datasets may test, at least one, each id once. Also readable as `evals.agents`. |
| `scorers` | `readonly Scorer[]` | `[]` | Scorers that datasets may name, each id once. |
| `realTools` | `{ [agentId]: readonly string[] }` | `{}` | Tools that always run for real, by name or by Code Mode path; results saved for them are not used. An unknown Agent throws here; an unknown tool rejects when an experiment starts. |

Invalid options throw `InvalidConfiguration`.

### close()

```ts
close(): Promise<void>
```

Stops the running experiments, which end as `failed` with the code `Disposed` and can continue later, and passes of `monitor.run()`, which reject with `Disposed`; the next pass goes on. Later starts reject with `Disposed`. The storage stays open. `beavory.shutdown()` calls it for a registered `Evals`.

## datasets

Every method that takes an id also takes `{ scope }` last. A record that does not match the scope is treated as unknown.

| Method | Resolves with |
| --- | --- |
| `create({ id?, agentId, description?, scorers?, scope? })` | The `EvalDataset` |
| `get(id, query?)` | The dataset or `null` |
| `list({ agentId?, scope?, limit?, cursor? })` | A page, newest first |
| `update(id, { description?, scorers? }, query?)` | The changed dataset |
| `delete(id, query?)` | `true`, or `false` for an unknown id. Deletes its cases too. `EvalConflict` while it has experiments |

`EvalDataset` is `{ id, scope, agentId, description, scorers, createdAt, updatedAt }`.

## cases

| Method | Resolves with |
| --- | --- |
| `create({ id?, datasetId, input, … }, query?)` | The `EvalCase` |
| `createFromRun({ datasetId, streamId }, query?)` | A case from a stored run of the dataset's Agent, with an empty `expected`. `EvalConflict` when the run has not ended, core's `StreamNotFound` when it is unknown |
| `get(id, query?)` | The case or `null` |
| `list({ datasetId, scope?, limit?, cursor? })` | A page, oldest first |
| `update(id, changes, query?)` | The changed case |
| `delete(id, query?)` | `true`, or `false` for an unknown id |

`EvalCase` has `id`, `datasetId`, `scope`, `createdAt`, `updatedAt` and its content, `EvalCaseContent`:

| Field | Type | Default |
| --- | --- | --- |
| `input` | `string \| MessageData[]` | required |
| `context` | `JsonObject \| null` | `null` |
| `toolResults` | `SavedToolResult[]`: `{ tool, arguments }` or `{ tool, anyArguments: true }`, with `output` or `error` | `[]` |
| `approvals` | `SavedApproval[]`: `{ interruption, tool?, arguments?, payload?, value }` | `[]` |
| `expected` | `Expected`: `{ includes?, excludes?, calls?, callsInOrder?, notCalls?, answer? }` | `{}` |
| `metadata` | `JsonObject \| null` | `null` |

An approval without `tool` answers a plugin's own question, and fits an equal `payload`. A case has at most 1,000,000 characters of JSON; a longer one rejects with `InvalidData`.

## experiments

| Method | Resolves with |
| --- | --- |
| `run(options)` | The experiment when it completed, was cancelled or only waits. Rejects when it failed |
| `start(options)` | The running experiment, at once |
| `get(id, query?)` | The experiment or `null` |
| `list({ datasetId, scope?, limit?, cursor? })` | A page, newest first |
| `results(id, { status?, scope?, limit?, cursor? })` | A page of `EvalResult`, oldest first; 50 by default, at most 200, as every list |
| `answer(id, { resultId, answers }, options?)` | The running experiment. Keeps the answers, saved tool results and approvals, on the case and continues. `EvalConflict` while the experiment runs |
| `continue(id, options?)` | The running experiment. Runs what has no result, a `waiting` one or an `error`. Takes a `waiting` or `failed` experiment, a `completed` one with errors, or a `running` one whose process stopped and whose lease ended |
| `cancel(id, query?)` | The cancelled experiment. Finished results stay; it cannot continue |
| `compare(baselineId, id, query?)` | An [`EvalComparison`](#evalcomparison) |
| `delete(id, query?)` | `true`, or `false` for an unknown id. Deletes its results too |

`RunExperimentOptions`, for `run` and `start`:

| Name | Type | Default | Description |
| --- | --- | --- | --- |
| `datasetId` | `string` | required | |
| `model` | `ModelSelection` | the Agent's | Another model. |
| `modelOptions` | `JsonObject` | the Agent's | |
| `instructions` | `string \| Instruction` | the Agent's | Other instructions, in place of all of the Agent's own. What plugins and hooks add stays. |
| `repeat` | `number` | `1` | 1 to 1000. |
| `concurrency` | `number` | `4` | 1 to 100. |
| `scope` | `Scope` | `{}` | Finds only a dataset that matches it. The Agent runs in the dataset's own scope. |
| `signal` | `AbortSignal` | none | Cancels the experiment. |

`ContinueExperimentOptions`, for `answer` and `continue`, has `model`, `concurrency`, `scope` and `signal`. Pass `model` only for an adapter that the Agent cannot find again by its reference. Instructions given at the start stay. Both reject with `EvalChanged` when the Agent's own instructions, unless others were given, its tools, its scorers or `realTools` changed since the start.

### EvalExperiment

| Field | Description |
| --- | --- |
| `id`, `datasetId`, `agentId`, `scope` | |
| `status` | `running`, `waiting`, `completed`, `cancelled` or `failed` (`EVAL_EXPERIMENT_STATUS`) |
| `model`, `modelOptions`, `instructions`, `tools`, `realTools`, `scorers`, `agentDigest` | What was tested. `agentDigest` changes with the instructions and tool definitions |
| `repeat`, `caseIds` | The dataset's cases when it started |
| `summary` | `{ total, passed, failed, errors, waiting, unchecked, usage, judgeUsage }`. The usage includes broken results that ran again |
| `error` | Why it failed, otherwise `null` |
| `version`, `leaseExpiresAt` | For the store. A process holds a running experiment for 5 minutes after its last write (`EVAL_LEASE_MS`) |
| `createdAt`, `updatedAt`, `endedAt` | |

### EvalResult

| Field | Description |
| --- | --- |
| `id`, `experimentId`, `caseId`, `repetition`, `scope` | `repetition` counts from 0 |
| `status` | `passed`, `failed`, `error` or `waiting` (`EVAL_RESULT_STATUS`) |
| `case` | The case's content as it was; `null` when it was deleted before this result ran |
| `text`, `output`, `messages` | The answer, the structured output and the conversation |
| `tools` | `{ toolName, arguments, status, output, error, real }[]`; `status` is `succeeded`, `failed` or `denied` |
| `checks` | `{ kind, expected, passed }[]`, one per expectation; `kind` is `includes`, `excludes`, `call`, `order` or `notCall` |
| `scores` | `{ scorer, score, passed, reason }[]`; `passed` is `null` for a number without a `min` |
| `waitingFor` | `{ kind: "tool", tool, arguments }` or `{ kind: "approval", interruption, tool, arguments, payload, responseJsonSchema }` |
| `usage`, `judgeUsage`, `durationMs`, `error`, `createdAt` | |

A result of more than 4,000,000 characters is stored without its messages and the arguments and outputs of its tools. If it waits, it starts from the beginning when it continues.

### EvalComparison

Both experiments must be of one dataset, otherwise `compare` rejects with `InvalidConfiguration`.

| Field | Description |
| --- | --- |
| `criteria` | `{ criterion, baseline, experiment, verdict }[]`: averages over the compared cases, `"passed"` first, then by scorer id. `verdict` is `better`, `worse`, `unclear`, or `null` when the scorer's `min` or judge changed and, for `"passed"`, when a scorer was added or removed |
| `cases` | `{ caseId, toolResultsDiffer, criteria }[]`; each criterion has an `EvalSpread` per side: `{ average, lowest, highest, count }`. `toolResultsDiffer`: an equal call has another saved result; such a case is still compared |
| `worse` | Cases that pass less often than before, whatever the verdict |
| `changed`, `added`, `removed`, `unfinished` | Cases that were not compared, or only in part |
| `results`, `usage`, `durationMs` | Totals of the compared cases, per side |

The verdict comes from a two-sided sign-flip test on the differences per case, at 5%.

## monitor

Scores the runs that a Controller stored. See [Monitor and feedback](../docs/evals/monitor.md).

| Method | Resolves with |
| --- | --- |
| `run(options)` | An `EvalMonitorPass`, `{ scored, errors, remaining }`. One pass over the Agent's runs that ended since the last one |
| `scores({ agentId, scorer?, passed?, streamId?, scope?, limit?, cursor? })` | A page of `EvalRunScore`, newest run first. `scorer: null` gives feedback only |
| `summary({ agentId, since?, scope? })` | `EvalScoreDay[]`, oldest day first, for runs that started from `since` on, 30 days ago by default |
| `delete({ streamId }, query?)` | `true`, or `false` when the run has neither scores nor feedback |

`RunMonitorOptions`:

| Name | Type | Default | Description |
| --- | --- | --- | --- |
| `agentId` | `string` | required | Its runs must be stored by a Controller, otherwise `InvalidConfiguration`. |
| `scorers` | `readonly string[]` | required | Ids of scorers of this `Evals`. |
| `sample` | `number` | `1` | The share of the runs to score, 0 to 1. Decided from the run's id, so every pass and server decides alike. Applies to every run not scored yet. |
| `limit` | `number` | `100` | Runs this pass scores at most, 1 to 1000. |
| `concurrency` | `number` | `4` | Runs scored at a time, 1 to 100. |
| `since` | `string` | now | ISO date. Used only by the first pass of this Agent and `scope`: where to start. |
| `scope` | `Scope` | `{}` | Scores only runs that match it. Each different `scope` keeps its own position. |
| `signal` | `AbortSignal` | none | Stops the pass. The next one goes on. |

`EvalMonitorPass`:

| Field | Description |
| --- | --- |
| `scored` | Runs whose scorers all answered |
| `errors` | Runs with a scorer that broke or a score the storage refused, and runs given up because more than 1000 were waiting to end or to be recovered |
| `remaining` | Runs left for the next pass: at least so many, and 0 only when none is, apart from runs that have been waiting for over an hour and were not among the 100 this pass checked. `null` when another pass holds the monitor and this one did nothing |

Only `completed` and `stopped` runs are scored, and a `failed` one that is recovered within a day of its start. Of the runs that wait for more than an hour, a pass looks at 100. A scorer that broke, or gave no answer in 5 minutes, is tried in three passes, then its error is stored as the score. So is a reason of more than 100,000 characters. The pass holds the monitor for 5 minutes after its last write (`EVAL_LEASE_MS`) and renews it while it works; a pass that lost it rejects with `EvalConflict`.

### EvalRunScore

| Field | Description |
| --- | --- |
| `id`, `agentId`, `streamId`, `threadId`, `scope` | The run that was scored; `scope` is the run's |
| `scorer` | `null` for feedback |
| `score`, `passed`, `reason` | As in a [result](#evalresult). For feedback, `passed` is `score >= 0.5` and `reason` is the comment. All `null` when the scorer broke |
| `usage` | The judge's tokens in the pass that stored the score |
| `error` | Why the scorer broke, otherwise `null` |
| `ranAt`, `createdAt` | When the run started, and when the score was stored |

### EvalScoreDay

`{ day, scorer, count, average, failed, errors }`: the runs that started on `day`, in UTC, as `2026-12-30`. `count` and `average` leave out scorers that broke, which `errors` counts.

## feedback

| Method | Resolves with |
| --- | --- |
| `create({ streamId, score, comment? }, query?)` | The `EvalRunScore`. One per run: a second one replaces it |

`score` is from 0 to 1, and `comment` has at most 2000 characters. A run that is unknown, or outside `scope`, rejects with core's `StreamNotFound`.

## Scorers

`evals.scorers.list()` resolves with those given to the constructor, as `{ id, min, judge }`. `min` is `null` without a limit. `judge` has the `model` and `criteria` of a judge and is `null` for your own function.

### judge()

```ts
judge(options: { id: string; model: ModelAdapter; criteria: string; min?: number }): Scorer
```

Asks a model for a reason and a score from 0 to 1. The model must support structured output. A judge that gives no score makes the result an `error`.

### defineScorer()

```ts
defineScorer(options: {
  id: string;
  min?: number;
  score(input: ScorerInput, context: { signal: AbortSignal }): ScoreValue | Promise<ScoreValue>;
}): Scorer
```

`ScorerInput` has `input`, `context`, `expected` and `metadata` of the case, and `text`, `output`, `messages`, `tools`, `usage` and `durationMs` of the result. For a real run, `expected` is `{}` and `metadata` is `null`. An `id` has at most 200 characters. `ScoreValue` is a number from 0 to 1, a boolean, `{ score, reason? }` or `null` when the scorer does not apply. A scorer that throws or returns something else makes the result an `error`.

## EvalStorage

```ts
interface EvalStorage {
  evals(): Promise<EvalStore>;
}
```

What `Evals` needs of a storage. Return the same store to every caller. [`MemoryStorage`](storage.md#memorystorage) and the [database storages](databases.md#storages) work as they are; implement it to [write your own](../docs/storage.md#write-your-own).

## EvalStore

What `evals()` of a storage returns. Beavory never calls `close()`:

```ts
interface EvalStore {
  createDataset(dataset: CreateEvalDataset): Promise<EvalDataset>;
  getDataset(id: string, query?: StateQuery): Promise<EvalDataset | null>;
  listDatasets(query?: EvalDatasetsQuery): Promise<Page<EvalDataset>>;
  updateDataset(id: string, changes: EvalDatasetChanges, query?: StateQuery): Promise<EvalDataset>;
  deleteDataset(id: string, query?: StateQuery): Promise<boolean>;

  createCase(evalCase: CreateEvalCase, query?: StateQuery): Promise<EvalCase>;
  getCase(id: string, query?: StateQuery): Promise<EvalCase | null>;
  listCases(query: EvalCasesQuery): Promise<Page<EvalCase>>;
  updateCase(id: string, changes: EvalCaseChanges, query?: StateQuery): Promise<EvalCase>;
  answerCase(id: string, answers: { toolResults: readonly SavedToolResult[]; approvals: readonly SavedApproval[] }, query?: StateQuery): Promise<EvalCase>;
  deleteCase(id: string, query?: StateQuery): Promise<boolean>;

  createExperiment(experiment: CreateEvalExperiment): Promise<EvalExperiment>;
  getExperiment(id: string, query?: StateQuery): Promise<EvalExperiment | null>;
  listExperiments(query: EvalExperimentsQuery): Promise<Page<EvalExperiment>>;
  claimExperiment(id: string, version: number, query?: StateQuery): Promise<EvalExperiment>;
  renewExperiment(id: string, version: number): Promise<EvalProgress>;
  saveResult(id: string, version: number, result: SaveEvalResult, replay: EvalReplay | null): Promise<{ experiment: EvalProgress; result: EvalResult }>;
  finishExperiment(id: string, version: number, outcome: EvalExperimentOutcome): Promise<EvalProgress>;
  deleteExperiment(id: string, query?: StateQuery): Promise<boolean>;

  getResult(id: string, query?: StateQuery): Promise<EvalResult | null>;
  listResults(query: EvalResultsQuery): Promise<Page<EvalResult>>;
  getReplay(resultId: string): Promise<EvalReplay | null>;

  claimMonitor(monitor: { agentId: string; scope: Scope; since: string }): Promise<EvalMonitor | null>;
  renewMonitor(id: string, version: number): Promise<EvalMonitor>;
  finishMonitor(id: string, version: number, position: EvalMonitorPosition): Promise<EvalMonitor>;
  saveRunScores(scores: readonly EvalRunScore[]): Promise<void>;
  listRunScores(query: EvalRunScoresQuery): Promise<Page<EvalRunScore>>;
  summarizeRunScores(query: EvalScoreDaysQuery): Promise<EvalScoreDay[]>;
  deleteRunScores(streamId: string, query?: StateQuery): Promise<boolean>;
  close(): Promise<void>;
}
```

Each write reads the stored record, applies its rule with one of the helpers below and stores what that returns, in one transaction. `claimExperiment`, `renewExperiment`, `saveResult`, `finishExperiment`, `renewMonitor` and `finishMonitor` write only if the stored `version` is still the one they were given. `EvalProgress` is the part of an experiment that changes while it runs, so a result does not rewrite the whole experiment. `EvalReplay` is what a waiting result already paid for. `EvalMonitor` is how far the runs of an Agent in a scope are scored; `claimMonitor` creates it, and gives `null` while another pass holds it.

| Helper | Use |
| --- | --- |
| `prepareEvalDataset`, `changeEvalDataset` | `createDataset`, `updateDataset` |
| `prepareEvalCase`, `changeEvalCase`, `answerEvalCase` | `createCase`, `updateCase`, `answerCase` |
| `prepareEvalExperiment`, `claimEvalExperiment`, `renewEvalExperiment`, `finishEvalExperiment` | The same methods of the store |
| `saveEvalResult`, `evalResultId` | `saveResult`; the id of a result |
| `claimEvalMonitor`, `renewEvalMonitor`, `finishEvalMonitor`, `evalMonitorId` | `claimMonitor`, `renewMonitor`, `finishMonitor`; the id of a monitor |
| `prepareEvalRunScore`, `evalScoreDays` | `saveRunScores`; `summarizeRunScores` for a store that cannot group |
| `evalDatasetNotFound`, `evalCaseNotFound`, `evalExperimentNotFound`, `evalAlreadyExists`, `evalDatasetInUse` | Throw the matching error |
| `evalBinding`, `evalAfter`, `evalPage` | Pages and their cursors |

### evalStoreConformance()

```ts
import { evalStoreConformance } from "@beavory/evals/testing";

evalStoreConformance(name: string, factory: () => Promise<EvalStore>): void
```

Registers a Vitest `describe(name)` block with the behavior every `EvalStore` must have. Call it with a factory that opens an empty store:

```ts
import { evalStoreConformance } from "@beavory/evals/testing";
import { MyStorage } from "./my-storage.js";

evalStoreConformance("my storage", () => new MyStorage().evals());
```

## Over HTTP

Register the `Evals` with [`new Beavory({ agents, evals })`](server.md#constructor). See the [routes](http-api.md#evals), [`client.evals`](client.md#evalsclient) and [what differs over HTTP](../docs/evals/server-and-client.md#use-them-from-the-client).

## Errors

Evals errors are `BeavoryEvalError`, a `BeavoryError` with a `code` from `EVAL_ERROR_CODE`:

| Code | When |
| --- | --- |
| `EvalDatasetNotFound`, `EvalCaseNotFound`, `EvalExperimentNotFound`, `EvalResultNotFound` | The id is unknown in this scope |
| `EvalConflict` | Another process holds the experiment, it is in the wrong state, a run has not ended, an id is taken, or a dataset still has experiments |
| `EvalChanged` | The Agent, its scorers or `realTools` changed since the experiment started. Start a new one |

Bad options reject with core's `InvalidConfiguration` and bad data with `InvalidData`, both before any model call.

## Related

- [Evals guide](../docs/evals/index.md)
- [Testing](testing.md)
- [Databases](databases.md#storages)
