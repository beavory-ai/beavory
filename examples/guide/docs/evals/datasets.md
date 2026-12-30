---
title: Datasets and cases
description: "Write cases by hand or make them from stored runs, and save tool results, approvals and expectations."
---

# Datasets and cases

A dataset holds the cases for one agent. A case is one question, together with everything its answer depends on.

## Create a dataset

```ts
await evals.datasets.create({
  id: "refunds",
  agentId: "support",
  description: "Refunds, with and without a reason",
});
```

`id` is generated when you leave it out. `scorers: ["polite"]` names the [scorers](scoring.md) that rate each result; each must be in `new Evals({ scorers })`, otherwise the experiment does not start.

With a `scope`, such as `{ tenantId: "acme" }`, the agent runs in that scope, and a call that gives another `scope` does not find the dataset. A call without `scope` finds every dataset.

## Write a case

```ts
await evals.cases.create({
  datasetId: "refunds",
  input: "Order 1042 arrived broken. I want my money back.",
  toolResults: [
    { tool: "get_order", arguments: { orderId: 1042 }, output: { total: 20, status: "delivered" } },
    { tool: "refund_order", anyArguments: true, output: { ok: true } },
  ],
  expected: {
    calls: [{ tool: "refund_order", arguments: { orderId: 1042 } }],
    includes: ["1042"],
    notCalls: ["cancel_order"],
  },
  metadata: { topic: "broken" },
});
```

| Field | Meaning |
| --- | --- |
| `input` | A text, or messages when the question needs the conversation before it |
| `context` | The agent's [context](../agents/index.md#request-data), checked by its `contextSchema` when the case runs |
| `toolResults` | What tools give instead of running |
| `approvals` | Answers for tools that ask a person first |
| `expected` | What a good run does |
| `metadata` | Your own JSON, which scorers receive |

## Save tool results

A saved result fits a call of the same tool with the same arguments, in any order. An entry with equal arguments is used before one with `anyArguments`.

| You want | Write |
| --- | --- |
| One result for one call | `{ tool, arguments, output }` |
| The same result for every call | `{ tool, anyArguments: true, output }` |
| A tool that fails | `error: "Out of stock"` in place of `output` |
| Another result the second time | Two entries with the same arguments. They are given in order, and the last one repeats |

Testing a failure is worth it. It shows whether the agent tells the customer the truth when the refund did not work:

```ts
await evals.cases.create({
  datasetId: "refunds",
  input: "Refund order 1043, please.",
  toolResults: [{ tool: "refund_order", anyArguments: true, error: "The bank refused the refund" }],
  expected: { excludes: ["has been refunded"] },
});
```

`arguments` are compared as the model wrote them, after any `tool.prepare` hook. A default that your `inputSchema` fills in is not part of them. A tool that a [Code Mode](../../plugins/code-mode/index.md) script calls has its path there as name, such as `shop.refund`.

Two limits: only data and text can be saved, not an image. And a tool's `outputSchema` parses a saved output again, so a schema that changes its value changes it twice.

## Save approvals

When a plugin [asks a person before a tool runs](../../plugins/plugins-and-hooks/suspend-and-resume.md#ask-a-person-before-a-tool-runs), or Code Mode's `requireApproval` does, it asks in an experiment too. Save the answer:

```ts
await evals.cases.create({
  datasetId: "refunds",
  input: "Refund the 900 dollars of order 1044.",
  approvals: [{
    interruption: "tool-approval:confirm",
    tool: "refund_order",
    arguments: { orderId: 1044, amount: 900 },
    value: { approved: true },
  }],
  toolResults: [{ tool: "refund_order", arguments: { orderId: 1044, amount: 900 }, output: { ok: true } }],
});
```

`interruption` is the id of the question. Run the case once without an answer, and `waitingFor` shows it with the arguments to answer. An approval fits only equal arguments: a yes for order 1044 never approves order 1045.

A tool that asks by itself with [`context.suspend()`](../agents/suspend-and-resume.md) does not run in an experiment, so it does not ask. Save its final result in `toolResults`.

## What you can expect

Each entry is one check, and all of them must hold:

| Field | Holds when |
| --- | --- |
| `includes` | The answer has each of these texts, in any case |
| `excludes` | The answer has none of them |
| `calls` | Each of these tools was called and not denied. `arguments` lists only the ones that must be equal, so `{ orderId: 1042 }` accepts any `amount`. The same entry twice needs two calls |
| `callsInOrder: true` | `calls` happened in this order. Other calls may lie between them |
| `notCalls` | The agent did not try to call these tools |
| `answer` | Nothing by itself. It is a model answer that a [judge](scoring.md#ask-a-judge-model) or your own scorer receives |

Expect only what must be true of every good answer. `includes: ["1042"]` survives a new wording; a whole sentence does not.

## Make a case from a real run

The best cases are the ones that went wrong. If your agent runs with a [Controller](../controller.md) that stores its runs, turn one into a case:

```ts
const evalCase = await evals.cases.createFromRun({ datasetId: "refunds", streamId });
await evals.cases.update(evalCase.id, { expected: { notCalls: ["refund_order"] } });
```

`streamId` is on every result, such as `(await session.generate("…")).streamId`. The run must have ended. The case gets the question, the conversation before it, the tool results and the approvals.

- `expected` stays empty, because the run may have been wrong. Say what it should have done.
- The case holds what your customer wrote and what your tools returned. Remove what a dataset must not keep.
- Results of the calls in a Code Mode script are stored only when the script can pause for an approval. The case asks for the others when it first runs.

## Change and delete

```ts
await evals.cases.update(evalCase.id, { input: "Refund order 1042." });
await evals.cases.delete(evalCase.id);
```

Each result keeps a copy of its case, so old experiments still show what was asked. A dataset can be deleted, with its cases, once its experiments are deleted.

A case has at most 1 million characters.
