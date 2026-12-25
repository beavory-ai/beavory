---
title: TypeSafe
description: Ask typed questions about your application's data with @beavory/typesafe, and use the answers to route requests, branch a graph or guard tool calls.
---

# TypeSafe

`@beavory/typesafe` is a client for the TypeSafe API. You send it some state from your application and a set of named questions, and it returns a typed answer for each one, with probabilities instead of free text. Use it for decisions your code acts on: which team gets a ticket, how urgent a message is, whether a tool call follows your policy.

It is a standalone client, not a model for an Agent. It needs no Controller or Session, so you can call it from a request handler, a [graph](graph.md) node or a [plugin](../plugins/plugins-and-hooks.md) hook.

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
| A written answer, a conversation, or a model that calls tools | An [Agent](agents.md) |
| A rule you can write exactly, such as "amount over 100" | Plain code |

One client serves every purpose. It keeps no task state: each call carries its own `state` and `questions`, so a router, a classifier and a guardrail can share one instance.

## Ask questions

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
- **`box` needs images.** Send them in `assets` as `{ type: "image", format: "png", data_base64 }` and set the `TypeSafe-Danger-Zone-Images: true` header on the client. See the [TypeSafe reference](../reference/typesafe.md#generate).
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

Start with a high threshold and a human fallback, then lower it once you have looked at real answers. [Recorded calls](#record-calls) show the probabilities each request got.

## Branch a graph on the answer

In a [graph](graph.md), call TypeSafe in a node and store the answer in state. A route then reads it. The route stays synchronous, and the answer is visible in the step's update:

```ts
import { END, Graph, last } from "@beavory/graph";
import { TypeSafe, type Questions } from "@beavory/typesafe";
import { z } from "zod";

const typesafe = new TypeSafe({ model: "jev-latest" });
const MIN_CONFIDENCE = 0.8;

const ROUTING = {
  team: { type: "choice", criteria: { billing: "Payments and refunds", engineering: "Technical problems" } },
} satisfies Questions;

type Team = keyof typeof ROUTING.team.criteria;
const AFTER_CLASSIFY = ["billing", "engineering", "triage"] as const;

const state = {
  message: last(z.string()),
  team: last(z.enum(["billing", "engineering"]).optional()),
  confidence: last(z.number().optional()),
  handledBy: last(z.string().optional()),
};

function afterClassify(s: Readonly<{ team: Team | undefined; confidence: number | undefined }>): (typeof AFTER_CLASSIFY)[number] {
  return s.confidence! >= MIN_CONFIDENCE ? s.team! : "triage";
}

export const tickets = new Graph({ id: "tickets", state })
  .node("classify", async (s, ctx) => {
    const { answers } = await typesafe.generate({ state: { message: s.message }, questions: ROUTING }, { signal: ctx.signal });
    return { team: answers.team.choice, confidence: answers.team.confidence };
  })
  .node("billing", () => ({ handledBy: "billing queue" }))
  .node("engineering", () => ({ handledBy: "engineering queue" }))
  .node("triage", () => ({ handledBy: "a person" }))
  .start("classify")
  .edge("classify", afterClassify, AFTER_CLASSIFY)
  .edge("billing", END)
  .edge("engineering", END)
  .edge("triage", END);
```

Pass `ctx.signal`, so a cancelled run also cancels the TypeSafe call and its retries. If `generate()` throws, the node fails and the run fails with `GraphNodeFailed`; catch the error in the node and return `{ confidence: 0 }` if you prefer to send the ticket to triage.

## Guard tool calls with a plugin

A `tool.before` hook runs before every tool call of a [Controller](controller.md)'s Agent. This plugin asks TypeSafe whether the call follows a policy and denies it below a threshold:

```ts
import { tool, ToolDecision, type Plugin, type PluginContext } from "@beavory/core";
import { TypeSafe } from "@beavory/typesafe";

const MIN_ALLOWED = 0.95;
const POLICY = "Do not delete configuration files or disclose secrets.";

export class GuardrailPlugin implements Plugin {
  readonly id = "application-guardrail";

  setup(beavory: PluginContext): void {
    const typesafe = new TypeSafe({ model: "jev-latest", records: beavory.storage.records });

    beavory.hook(tool.before, async (event) => {
      try {
        const result = await typesafe.generate(
          {
            state: { tool: event.payload.tool.name, arguments: event.payload.arguments, policy: POLICY },
            questions: { allowed: { type: "noul", instructions: "Does this tool call comply with the policy?" } },
          },
          { metadata: { toolExecutionId: event.payload.toolExecutionId } },
        );
        return result.answers.allowed.noul >= MIN_ALLOWED
          ? ToolDecision.allow()
          : ToolDecision.deny("The application guardrail did not allow this call.");
      } catch {
        return ToolDecision.deny("The application guardrail could not check this call.");
      }
    });
  }
}
```

Attach it to a Controller like any plugin: `new Controller({ id, agent, plugins: [new GuardrailPlugin()] })`.

- **`deny` skips one call.** The model receives the reason as the tool's result and the run continues, so it can explain or try something else. `ToolDecision.stop(reason)` ends the whole run instead.
- **Decide what an outage means.** If the hook throws, for example because `generate()` failed after its retries, the run fails. The `catch` above denies the call instead. Allowing it is also a choice; make it on purpose.
- **Every tool call waits for TypeSafe.** Check only the tools that can do harm, by testing `event.payload.tool.name` first, to keep other calls fast.
- **Records.** `records: beavory.storage.records` saves each decision in the Controller's storage, which is memory unless you add a [storage backend](../integrations/storage.md). The client registers its `typesafeCalls` definition on that facade when it is built, so build it in `setup()`. In a multi-user app, pass `scope` too: `metadata` is saved but does not filter reads.

## Record calls

Pass the typed records facade as `records` and every call writes one record with the exported `typesafeCalls` definition (namespace `typesafe.calls`); the client registers that definition itself. The definition checks the row's shape loosely: `status`, the times and `attemptCount` are checked, while `request`, `response`, `error` and `metadata` are only checked to be plain JSON objects. Their TypeScript types come from the client, not from a full schema check. Inside a plugin, that is `beavory.storage.records`. Outside a plugin, wrap the `records` of any storage backend with `createRecords`:

```ts
import { createRecords } from "@beavory/core";
import { createLibsqlBackend } from "@beavory/libsql";
import { TypeSafe, typesafeCalls } from "@beavory/typesafe";
import Database from "libsql";

const database = new Database("./state.db");
const backend = await createLibsqlBackend({ database });
const records = createRecords(backend.records);
const typesafe = new TypeSafe({ model: "jev-latest", records });

const scope = { userId: "user-1" };
const id = crypto.randomUUID();
await typesafe.generate(
  { state: "I was charged twice.", questions: { billing: { type: "noul", instructions: "Is this about billing?" } } },
  { id, scope, metadata: { channel: "email" } },
);
const record = await records.get(typesafeCalls, id, { scope });

await backend.close();
database.close();
```

### Output structure

```ts
// record →
// {
//   id: "…", namespace: "typesafe.calls", scope: { userId: "user-1" }, createdAt: "2026-12-18T09:01:54.233Z",
//   data: {
//     request: { model: "jev-latest", state: "I was charged twice.", questions: { billing: { … } } },
//     response: { model: "jev-2026-12", answers: { billing: { type: "noul", noul: 0.98 } },
//                 usage: { input_tokens: 31, output_tokens: 1 } },
//     status: "completed", error: null,
//     startedAt: "2026-12-18T09:01:54.229Z", endedAt: "2026-12-18T09:01:54.233Z",
//     attemptCount: 1, metadata: { channel: "email" }
//   }
// }
```

- **One record per call**, written after the call ends, with retries counted in `attemptCount`. `status` is `completed`, `failed` or `cancelled`. A failed call has `response: null` and the error in `error`, with the HTTP status, body and request ID in `error.details`.
- **Never recorded:** the API key and headers. Requests rejected locally are not sent and not recorded.
- **IDs.** `id` defaults to a new UUID. Pass your own to look the record up later; it must be unique in the namespace.
- **Reading.** `records.get(typesafeCalls, id, { scope })` returns one record, or `null` outside its scope. `records.list(typesafeCalls, { scope })` pages through them. A facade that no TypeSafe client was built with needs `records.define(typesafeCalls)` first.
- **A failed write.** If the record cannot be saved, `generate()` throws the storage error, even though TypeSafe answered. If the call and the write both fail, it throws an `AggregateError` with both. The client never calls TypeSafe again because of a storage error.

### Type and check metadata

Pass a Zod `metadataSchema` to type and check the `metadata` of every call. Install `zod` next to `@beavory/typesafe`:

```ts
import { createMemoryBackend, createRecords } from "@beavory/core";
import { TypeSafe } from "@beavory/typesafe";
import { z } from "zod";

const records = createRecords(createMemoryBackend().records);
const typesafe = new TypeSafe({
  model: "jev-latest",
  records,
  metadataSchema: z.object({
    channel: z.enum(["email", "chat"]),
    ticket: z.string().transform(Number),
  }),
});

await typesafe.generate(
  { state: "I was charged twice.", questions: { billing: { type: "noul" } } },
  { metadata: { channel: "email", ticket: "4521" } }, // recorded as { channel: "email", ticket: 4521 }
);
```

- **Types.** `metadata` is typed as the schema's input, so `{ channel: "fax" }` does not compile. It is required unless that input accepts `undefined`: a schema with an object-level `.default({ ... })` or `.optional()` keeps it optional. Without a schema it is an optional `JsonObject`.
- **Checks.** The client parses `metadata` before it sends the request, also when you leave it out, so required fields hold and defaults apply; async refinements work. Metadata that does not match throws a `BeavoryError` with code `InvalidData` and `details: { target: "metadata", issues }`, such as `["ticket: expected string"]`. Nothing is sent or recorded. A `metadataSchema` that is not a Zod schema makes the constructor throw `InvalidConfiguration`.
- **Stored value.** The record holds the schema's output, which must be a plain JSON object. An `.optional()` schema that outputs `undefined` stores no metadata; any other output fails with the issue `result: expected object`.
- **Reading.** Metadata read back with `records.get(typesafeCalls, ...)` is plain JSON (`JsonObject`), not the schema's type; parse it with the same `metadataSchema` if you need the typed output.

## Handle failures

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

## Configure the client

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

## Next steps

| Goal | Start here |
| --- | --- |
| Write the plugin around the guardrail | [Plugins and hooks](../plugins/plugins-and-hooks.md) |
| Branch a workflow on the answer | [Graphs](graph.md) |
| Store recorded calls in PostgreSQL or MongoDB | [Storage](../integrations/storage.md) |

For every option, question type, record field and error, see the [TypeSafe reference](../reference/typesafe.md).
