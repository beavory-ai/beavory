---
title: TypeSafe overview
description: "Get a typed decision, such as a category or a yes or no, with its probability."
---

# TypeSafe overview

`@beavory/typesafe` is a client for the TypeSafe API. You send it some state from your application and a set of named questions, and it returns a typed answer for each one, with probabilities instead of free text. Use it for decisions your code acts on: which team gets a ticket, how urgent a message is, whether a tool call follows your policy.

It is a standalone client, not a model for an Agent. It needs no Controller or Session, so you can call it from a request handler, a [graph](../graph/index.md) node or a [plugin](../../plugins/plugins-and-hooks/index.md) hook.

## Quickstart

Install the packages and set `TYPESAFE_API_KEY` in your `.env` file:

```sh
npm install @beavory/core @beavory/typesafe
```

Save this as `route.ts`:

```ts
// route.ts
import { TypeSafe } from "@beavory/typesafe";

const typesafe = new TypeSafe({ model: "jev-latest" });

const result = await typesafe.generate({
  state: { message: "I was charged twice for my order." },
  questions: {
    team: {
      type: "choice",
      instructions: "Choose the team responsible for this message.",
      criteria: { billing: "Payments and refunds", engineering: "Technical problems" },
    },
  },
});

console.log(result.answers.team.choice, result.answers.team.confidence);
```

Run it with `node --env-file=.env route.ts`. Here is what happens:

1. The client reads the API key from `TYPESAFE_API_KEY`. `model` is the default model for every call.
2. `generate()` checks the request locally, then sends `{ model, state, questions }` to `https://api.typesafe.ai/v1/systemone`.
3. It checks the response before returning it: every question has an answer of the right type, and a `choice` is one of your `criteria` keys. An invalid response throws `TypeSafeResponseError` instead of reaching your code.

It prints `billing` and a confidence between 0 and 1. The whole result looks like this:

```ts
// result → (probabilities and confidences are examples; real values depend on the input and the model)
// {
//   model: "jev-2026-12",                       the model that answered; may differ from the alias you asked for
//   answers: {
//     team: { type: "choice", choice: "billing", confidence: 0.97,
//             probabilities: { billing: 0.97, engineering: 0.03 } }
//   },
//   usage: { input_tokens: 42, output_tokens: 1 }
// }
```

The type of `result.answers.team.choice` is `"billing" | "engineering"`, taken from the keys of `criteria`, so a typo in a comparison such as `choice === "biling"` does not compile.

## When to use TypeSafe

Use TypeSafe when your code branches on the answer. You get a probability you can compare with a threshold, not text you have to parse.

| You need | Use |
| --- | --- |
| A decision your code acts on: a route, a category, a score, a policy check | TypeSafe |
| A written answer, a conversation, or a model that calls tools | An [Agent](../agents/index.md) |
| A rule you can write exactly, such as "amount over 100" | Plain code |

One client serves every purpose. It keeps no task state: each call carries its own `state` and `questions`, so a router, a classifier and a guardrail can share one instance.

## In this section

| Page | What it covers |
| --- | --- |
| [Ask questions](questions.md) | Write the state and the questions, and act on the answers. |
| [Use in a graph](graphs.md) | Let an answer choose the next step of a graph. |
| [Guard tool calls](tool-guard.md) | Check tool calls against your policy before they run. |
| [Record calls](records.md) | Keep each question and answer for a later review. |
| [Errors and configuration](errors-and-configuration.md) | Handle failed calls, and set timeouts and the endpoint. |

## Next steps

| Goal | Start here |
| --- | --- |
| Write the plugin around the guardrail | [Plugins and hooks](../../plugins/plugins-and-hooks/index.md) |
| Branch a workflow on the answer | [Graphs](../graph/index.md) |
| Store recorded calls in PostgreSQL or MongoDB | [Storage](../../integrations/storage.md) |

For every option, question type, record field and error, see the [TypeSafe reference](../../reference/typesafe.md).
