---
title: TypeSafe
description: Ask typed questions about your application's data with @tessar/typesafe, and use the answers to route requests or guard tool calls.
---

# TypeSafe

`@tessar/typesafe` is a client for the TypeSafe API. You give it some state from your application and a set of named questions; it returns a typed answer for each one, with probabilities instead of free text. Use it for decisions your code acts on: which team gets a ticket, whether a tool call follows your policy, how urgent a message is.

It is a standalone client, not a model for an Agent. It needs no Controller or Session.

## Quickstart

Install the packages and set `TYPESAFE_API_KEY` in your `.env` file:

```sh
npm install @tessar/core @tessar/typesafe
```

Save this as `route.ts`:

```ts
import { TypeSafe } from "@tessar/typesafe";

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

Run it with `node --env-file=.env route.ts`. It prints `billing` and a confidence between 0 and 1. The type of `choice` is `"billing" | "engineering"`, taken from the keys of `criteria`.

## When to use it

- Use TypeSafe when your code branches on the answer: routing, classification, scoring, policy checks. You get a probability you can compare to a threshold, not text you have to parse.
- Use an [Agent](agents.md) when you want a written answer, a conversation or tool use.
- One client serves every purpose. It keeps no task state: change `state` and `questions` on each call.

## Ask questions

A call can ask several questions about the same state. Each question has a `type`:

```ts
const review = await typesafe.generate({
  state: { message: "The app crashes when I upload a photo. This is urgent!" },
  questions: {
    isBug: { type: "noul", instructions: "Does the message report a software defect?" },
    urgency: {
      type: "score",
      instructions: "How urgent is the message?",
      criteria: ["Not urgent", "Somewhat urgent", "Very urgent"],
    },
  },
});

if (review.answers.isBug.noul > 0.8) console.log("Bug, urgency", review.answers.urgency.score);
```

- `noul` answers a yes/no question with the probability of yes, from 0 to 1.
- `choice` picks one of the keys in `criteria`, with a confidence and the probability of each option.
- `score` places the state on the ordered scale in `criteria`.
- `box` finds a region in an image. It needs image assets and an extra header; see the [TypeSafe reference](../reference/typesafe.md#questions-and-answers).

`state` can be text, a JSON object or an array. Pass the actual values; TypeSafe does not fill in templates.

## Guard tool calls with a plugin

A `tool.before` hook runs before every tool call. This plugin asks TypeSafe whether the call follows a policy and denies it below a threshold:

```ts
import { tool, type Plugin, type PluginContext } from "@tessar/core";
import { TypeSafe } from "@tessar/typesafe";

class GuardrailPlugin implements Plugin {
  readonly id = "application-guardrail";

  setup(tessar: PluginContext): void {
    const typesafe = new TypeSafe({ model: "jev-latest", records: tessar.storage.records });

    tessar.hook(tool.before, async event => {
      const result = await typesafe.generate(
        {
          state: {
            tool: event.payload.tool.name,
            arguments: event.payload.arguments,
            policy: "Do not delete configuration files or disclose secrets.",
          },
          questions: {
            allowed: { type: "noul", instructions: "Does this tool call comply with the policy?" },
          },
        },
        { metadata: { toolExecutionId: event.payload.toolExecutionId } },
      );
      return result.answers.allowed.noul >= 0.95
        ? { decision: "allow" }
        : { decision: "deny", reason: "The application guardrail did not allow this call." };
    });
  }
}
```

Attach it to a [Controller](controller.md) like any plugin. On `deny`, the model receives the reason as the tool's result and the run continues.

- The threshold, and what to do when TypeSafe is unreachable, are your policy. If the hook throws, for example because `generate()` failed, the whole answer fails. Catch the error and return `deny` if you prefer the run to continue.
- `records: tessar.storage.records` saves every call in the Controller's storage, so you can audit decisions later. In a multi-user app, also pass `scope` in the second argument; `metadata` alone does not filter records.

## Record calls without a Controller

Any Tessar storage backend can record calls. With libSQL:

```ts
import { createLibsqlBackend } from "@tessar/libsql";
import Database from "libsql";

const database = new Database("./state.db");
const backend = await createLibsqlBackend({ database });
const recorded = new TypeSafe({ model: "jev-latest", records: backend.records });

const scope = { userId: "user-1" };
const id = crypto.randomUUID();
await recorded.generate(
  { state: "I was charged twice.", questions: { billing: { type: "noul", instructions: "Is this about billing?" } } },
  { id, scope },
);
console.log(await backend.records.get("typesafe.calls", id, { scope }));

await backend.close();
database.close();
```

Each call writes one record in the `typesafe.calls` namespace with the request, the response or error, the status and timing. API keys are never recorded.

## Handle failures

The client retries timeouts, connection errors, HTTP 408, 429 and 5xx responses, up to 3 more times by default. Other errors are thrown:

```ts
import { TypeSafeAPIError } from "@tessar/typesafe";

try {
  await typesafe.generate({ state: "Hello", questions: { greeting: { type: "noul" } } });
} catch (error) {
  if (TypeSafeAPIError.isInstance(error)) console.error(error.status, error.requestId);
  else throw error;
}
```

Pass `signal` in the second argument of `generate()` to cancel a call.

## Next

| Goal | Start here |
| --- | --- |
| Write the plugin around the guardrail | [Plugins and hooks](../plugins/plugins-and-hooks.md) |
| Store recorded calls in PostgreSQL or MongoDB | [Storage](../integrations/storage.md) |
| Branch a workflow on the answer | [Graphs](graph.md) |

For every option, question type, record field and error, see the [TypeSafe reference](../reference/typesafe.md).
