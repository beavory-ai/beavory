---
title: Ask questions
description: "Write the state and the questions, and act on the answers."
---

# Ask questions

A call has two parts: what TypeSafe should look at, and what you want to know about it.

## Write the questions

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

### Output structure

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

### Keep answers typed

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

## Write the state

`state` is the data the questions are about. It can be text, a JSON object or an array:

- **Pass real values.** TypeSafe does not fill in templates: a string such as `"{message.user}"` is sent as it is.
- **Send what the decision needs, and name it.** An object such as `{ message, customerPlan, previousTickets }` is clearer to the model than one long string, and keeps unrelated data, such as personal details, out of the request.
- **Put the policy in the state when it changes.** A guardrail can send `{ tool, arguments, policy }`, so one question works for every policy you write.

## Act on the answer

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
