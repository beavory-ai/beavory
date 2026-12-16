---
title: Make decisions with TypeSafe
description: Use one @tessar/typesafe client for routing, classification and guardrails, including a tool guardrail plugin.
---

# Make decisions with TypeSafe

Goal: ask typed questions about application data, then use the answers to guard tool calls.

Prerequisites: Node.js 24.22.1 or newer and a TypeSafe API key. For the guardrail, know [Plugins and hooks](../concepts/plugins-and-hooks.md).

`TypeSafe` is a standalone client, not an Agent model adapter. One instance serves many purposes: change the state and questions on each call.

## 1. Install and configure

```sh
npm install @tessar/core @tessar/typesafe
```

Set `TYPESAFE_API_KEY`, or pass `apiKey` to the constructor.

## 2. Ask typed questions

```ts
import { TypeSafe } from "@tessar/typesafe";

const typesafe = new TypeSafe({ model: "jev-latest" });
const questions = {
  route: {
    type: "choice" as const,
    instructions: "Choose the responsible team.",
    criteria: { billing: "Payments", engineering: "Technical issues" },
  },
};

const first = await typesafe.generate({ state: { message: "Charged twice" }, questions });
const second = await typesafe.generate({ state: { message: "The app crashed" }, questions });
console.log(first.answers.route.choice, second.answers.route.choice);
```

State is text, an object or an array from your application. Reusing `questions` applies one task to new data; changing them gives the same client another task.

## 3. Check it works

The script prints one team per message, for example `billing engineering`. The answer type narrows to the keys in `criteria`.

## 4. Guard tool calls with a plugin

This plugin denies a tool call when the answer falls below a threshold. The threshold and the handling of provider errors are your application's policy, not a built-in permission system.

```ts
import { tool, type Plugin, type PluginContext } from "@tessar/core";
import { TypeSafe } from "@tessar/typesafe";

class GuardrailPlugin implements Plugin {
  readonly id = "application-guardrail";
  setup(tessar: PluginContext): void {
    const typesafe = new TypeSafe({
      model: "jev-latest",
      records: tessar.storage.records,
    });
    tessar.hook(tool.before, async event => {
      const result = await typesafe.generate({
        state: {
          tool: event.payload.tool.name,
          arguments: event.payload.arguments,
          policy: "Do not delete configuration files or disclose secrets.",
        },
        questions: {
          allowed: { type: "noul", instructions: "Does this tool call comply with policy?" },
        },
      }, {
        metadata: { toolExecutionId: event.payload.toolExecutionId },
      });
      return result.answers.allowed.noul >= 0.95
        ? { decision: "allow" }
        : { decision: "deny", reason: "Application guardrail threshold was not met" };
    });
  }
}
```

A `noul` answer is a probability from 0 to 1. Attach the plugin to a Controller like any other. Calls are recorded through the Controller's storage, which is memory unless you add a [storage backend](storage.md). In a multi-user app pass the right scope in the generate options: metadata alone does not filter records.

## Next steps

- The [package README](../../../packages/typesafe/README.md#persist-and-inspect-calls) covers standalone SQLite recording, response fields, retries and errors.
