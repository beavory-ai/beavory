---
title: TypeSafe overview
description: "Get a typed decision, such as a category or a yes or no, with its probability."
---
# TypeSafe overview

`@beavory/typesafe` is a client for the TypeSafe API. You send it some state from your application and a set of named questions, and it returns a typed answer for each one, with probabilities instead of free text. Use it for decisions your code acts on: which team gets a ticket, how urgent a message is, whether a tool call follows your policy.

It is a standalone client, not a model for an Agent. It needs no Controller or Session, so you can call it from a request handler, a [graph](../graph/index.md) node or a [plugin](../../plugins/plugins-and-hooks/index.md) hook.

## Quickstart

Install the packages and set `TYPESAFE_API_KEY` in your `.env` file:

```npm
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

## Ask questions

A call has two parts: what TypeSafe should look at, and what you want to know about it.

### Write the questions

A call can ask several questions about the same state. Each question has a `type` that fixes the shape of its answer:

```ts
import { TypeSafe } from "@beavory/typesafe";

const typesafe = new TypeSafe({ model: "jev-latest" });

const review = await typesafe.generate({
  state: { message: "The app crashes when I upload a photo. This is urgent!" },
  questions: {
    isBug: {
      type: "noul",
      instructions: "Does the message report a software defect?",
      criteria: { true: "Something in the product does not work", false: "A question, a request or feedback" },
    },
    urgency: {
      type: "score",
      instructions: "How urgent is the message?",
      criteria: ["Not urgent", "Somewhat urgent", "Very urgent"],
    },
  },
});
```

#### Output structure

```ts
// review.answers → (numbers are examples)
// {
//   isBug: { type: "noul", noul: 0.96 },
//   urgency: { type: "score", score: 1.8, confidence: 0.74,
//              legend: { "0": "Not urgent", "1": "Somewhat urgent", "2": "Very urgent" },
//              probabilities: { "0": 0.04, "1": 0.12, "2": 0.84 } }
// }
```

| `type` | Ask it | Question fields | Answer |
| --- | --- | --- | --- |
| `noul` | A yes-or-no question | `instructions`, optional `criteria: { true, false }` describing each side | `noul`: the probability of yes, from 0 to 1 |
| `choice` | Pick one of up to 255 labels | `instructions`, `criteria`: an object of label to description | `choice` (a key of `criteria`), `confidence`, `probabilities` per key |
| `score` | Place the state on an ordered scale of 1 to 10 levels | `instructions`, `criteria`: an array from lowest to highest | `score` from 0 to the last index (it can be fractional), `confidence`, `legend` and `probabilities` by index |
| `box` | Find a region in an image | `instructions` | `box: { top, bottom, left, right }`, `confidence` (can be `null`) |

- **Answers are independent.** All questions read the same state, and one answer does not feed the next. Ask in two calls when a question depends on another's answer.
- **Instructions belong to each question.** There are no global instructions. `instructions` and the descriptions in `criteria` can be text, a JSON object or an array.
- **A `score` is fractional.** `1.8` means between "Somewhat urgent" and "Very urgent", closer to the second. Round it, or compare it with a threshold.
- **`box` needs images.** Send them in `assets` as `{ type: "image", format: "png", data_base64 }` and set the `TypeSafe-Danger-Zone-Images: true` header on the client. See the [TypeSafe reference](../../reference/typesafe.md#generate).
- **Local checks.** A missing model, an empty `questions` object, a `choice` with no criteria or a `score` with more than 10 levels throws `InvalidConfiguration` before any request is sent.

#### Keep answers typed

`generate()` infers each answer's type from the questions you pass inline. When you keep questions in a variable, to reuse them across calls, TypeScript widens `type: "choice"` to `string` and the call does not compile. Add `as const` or `satisfies Questions`:

```ts
import { TypeSafe, type Questions } from "@beavory/typesafe";

const typesafe = new TypeSafe({ model: "jev-latest" });

const ROUTING = {
  team: {
    type: "choice",
    instructions: "Choose the team responsible for this message.",
    criteria: { billing: "Payments and refunds", engineering: "Technical problems" },
  },
} satisfies Questions;

for (const message of ["Charged twice", "The app crashed"]) {
  const result = await typesafe.generate({ state: { message }, questions: ROUTING });
  console.log(result.answers.team.choice); // "billing" | "engineering"
}
```

### Write the state

`state` is the data the questions are about. It can be text, a JSON object or an array:

- **Pass real values.** TypeSafe does not fill in templates: a string such as `"{message.user}"` is sent as it is.
- **Send what the decision needs, and name it.** An object such as `{ message, customerPlan, previousTickets }` is clearer to the model than one long string, and keeps unrelated data, such as personal details, out of the request.
- **Put the policy in the state when it changes.** A guardrail can send `{ tool, arguments, policy }`, so one question works for every policy you write.

### Act on the answer

A probability is not a decision. Pick a threshold for each question and decide what happens below it:

```ts
import { TypeSafe, type Questions } from "@beavory/typesafe";

const typesafe = new TypeSafe({ model: "jev-latest" });
const MIN_CONFIDENCE = 0.8;

const ROUTING = {
  team: { type: "choice", criteria: { billing: "Payments and refunds", engineering: "Technical problems" } },
} satisfies Questions;

export async function assignTeam(message: string): Promise<"billing" | "engineering" | "triage"> {
  const { answers } = await typesafe.generate({ state: { message }, questions: ROUTING });
  return answers.team.confidence >= MIN_CONFIDENCE ? answers.team.choice : "triage";
}
```

Start with a high threshold and a human fallback, then lower it once you have looked at real answers. [Recorded calls](records.md#store-each-call) show the probabilities each request got.

## Errors and configuration

TypeSafe is a remote service. Decide what your code does when it does not answer.

### Handle failures

The client retries timeouts, connection errors, and HTTP 408, 429 and 5xx responses, up to 3 more times by default. It waits as long as a `Retry-After` or `retry-after-ms` header says, up to 60 seconds; otherwise it waits 500 ms, then doubles the wait up to 5 seconds. Other errors are thrown at once:

```ts
import { TypeSafe, TypeSafeAPIError, TypeSafeResponseError } from "@beavory/typesafe";

const typesafe = new TypeSafe({ model: "jev-latest" });
const CALL_TIMEOUT_MS = 10_000;

try {
  await typesafe.generate(
    { state: "Hello", questions: { greeting: { type: "noul" } } },
    { signal: AbortSignal.timeout(CALL_TIMEOUT_MS) },
  );
} catch (error) {
  if (TypeSafeAPIError.isInstance(error)) console.error(error.status, error.body, error.requestId);
  else if (TypeSafeResponseError.isInstance(error)) console.error("Invalid response:", error.body);
  else throw error;
}
```

| Error | When |
| --- | --- |
| `TypeSafeAPIError` | An error status, after any retries. Has `status`, the parsed `body` and `requestId`. |
| `TypeSafeResponseError` | A success status with a body that is not a valid answer, such as a `choice` outside your `criteria`. Has the raw `body`. |
| `BeavoryError` with code `InvalidConfiguration` | Invalid options, request or questions, before anything is sent |
| `BeavoryError` with code `InvalidData` | `metadata` that does not match your `metadataSchema`, before anything is sent |
| Your abort reason, network and timeout errors | Thrown unchanged |

- `timeout` (default 30 seconds) applies to each attempt, so a call with retries can take longer. Pass a `signal` to put a limit on the whole call; it also stops a retry wait.
- `maxRetries: 0` turns retries off.

### Configure the client

```ts
import { TypeSafe } from "@beavory/typesafe";

const typesafe = new TypeSafe({
  apiKey: process.env.TYPESAFE_KEY_FOR_SUPPORT!,
  baseURL: "https://proxy.example.com/typesafe",
  model: "jev-latest",
  timeout: 15_000,
  maxRetries: 2,
  headers: { "TypeSafe-Danger-Zone-Long-Context": "true" },
});
```

- `apiKey` defaults to `TYPESAFE_API_KEY`. Without either, the constructor throws `InvalidConfiguration`.
- `baseURL` defaults to `TYPESAFE_BASE_URL`, then `https://api.typesafe.ai`. It is the service root, which may include a proxy path; the client adds `/v1/systemone`.
- `model` is the default. A request's own `model` overrides it for that call. The client never picks a model for you: with neither, `generate()` throws.
- `headers` are sent with every request. They cannot replace the API key or the JSON content type.
- `state` and `questions` are not constructor options. The client has no setup or cleanup, and never closes a backend you pass as `records`.

## In this section

| Page | What it covers |
| --- | --- |
| [Use in a graph](graphs.md) | Let an answer choose the next step of a graph. |
| [Guard tool calls](tool-guard.md) | Check tool calls against your policy before they run. |
| [Record calls](records.md) | Keep each question and answer for a later review. |

## Next steps

| Goal | Start here |
| --- | --- |
| Write the plugin around the guardrail | [Plugins and hooks](../../plugins/plugins-and-hooks/index.md) |
| Branch a workflow on the answer | [Graphs](../graph/index.md) |
| Store recorded calls in PostgreSQL or MongoDB | [Storage](../../integrations/storage.md) |

For every option, question type, record field and error, see the [TypeSafe reference](../../reference/typesafe.md).
