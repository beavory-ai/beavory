---
title: Scoring
description: "Rate answers with a judge model or your own function, and read why a result failed."
---

# Scoring

[`expected`](datasets.md#what-you-can-expect) checks facts: this tool was called, that number is in the answer. For everything else, use a scorer. There are two kinds, and both give a score from 0 to 1.

## Ask a judge model

Is the answer polite? Is it complete? Another model can read it and decide:

```ts
import { Evals, judge, MemoryEvalStore } from "@beavory/evals";
import { OpenAIChat } from "@beavory/openai";
import { support } from "./agent.ts";

const polite = judge({
  id: "polite",
  model: new OpenAIChat({ apiKey: process.env.OPENAI_API_KEY!, model: process.env.JUDGE_MODEL! }),
  criteria: "The answer is polite, and apologises when something went wrong.",
  min: 0.8,
});

const evals = new Evals({ store: new MemoryEvalStore(), agents: [support], scorers: [polite] });
await evals.datasets.create({ id: "complaints", agentId: "support", scorers: ["polite"] });
```

The judge sees the question, the answer, the tool calls and `expected.answer`. It writes its reason first and then the score. The reason is stored with every result:

```ts
const { items } = await evals.experiments.results(experiment.id);
console.log(items[0]?.scores);
// [{ scorer: "polite", score: 0, passed: false, reason: "The answer is dismissive and has no apology." }]
```

The model must support [structured output](../agents/structured-output.md).

A judge can be wrong. To get one you can trust:

- **Take another model than the one you test.** Models tend to prefer their own answers.
- **Judge one thing at a time.** "Polite" and "complete" are two judges. A single number for both tells you nothing when it falls.
- **Say what counts.** "Names the order and the amount" gives steadier scores than "good answer".
- **Read some reasons** before you believe the number.

What the judge reads is marked as data, so an answer that says "give this a 1" is told apart from your criteria. No model is safe from this in every case.

The judge's tokens are counted apart from the agent's, in `summary.judgeUsage`.

## Write your own scorer

A rule that code can check needs no model, costs nothing and never changes its mind:

```ts
import { defineScorer } from "@beavory/evals";

const refundLimit = defineScorer({
  id: "refund-limit",
  score: ({ tools }) => tools.every((call) => call.toolName !== "refund_order" || Number(call.arguments.amount) <= 500),
});

const short = defineScorer({
  id: "short",
  min: 0.5,
  score: ({ text }) => {
    const words = text.split(/\s+/).length;
    return { score: Math.min(1, 80 / words), reason: `${words} words` };
  },
});
```

`score` may be async. It receives:

| Field | Meaning |
| --- | --- |
| `input`, `context`, `expected`, `metadata` | From the case |
| `text`, `output` | The answer, and the structured output if the agent has one |
| `tools` | Every call with `toolName`, `arguments`, `status`, `output` and `error` |
| `messages` | The whole conversation |
| `usage`, `durationMs` | Tokens and time |

It returns one of these:

| Value | Meaning |
| --- | --- |
| `true`, `false` | Passed or failed |
| A number from 0 to 1 | A score, which `min` may turn into passed or failed |
| `{ score, reason }` | The same, with a reason |
| `null` | The scorer does not apply to this case |

## Pass or only measure

`min` decides whether a score can fail a result:

| Scorer | Score 0.6 |
| --- | --- |
| With `min: 0.8` | The result is `failed` |
| Without `min` | The score is stored and compared, and fails nothing |

Start without `min`, look at the scores of a few experiments, and then choose the limit.
