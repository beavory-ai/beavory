---
title: Prompts and input
description: "Add instructions, hide tools and check input before the model sees it."
---

# Prompts and input

Hooks can change what goes to the model, without a change to the Agent.

## Change what the model sees

`context.prepare` receives the complete request for the next model call: `instructions`, `messages`, `tools`, `model` and `options`. Return a changed copy to change what the model sees. It runs before every model request, so a value you compute there, like the time, stays current through a long run.

### Add instructions

`buildInstruction()` takes sections and sorts them by `order`, lowest first, with a missing `order` counted as 0 and ties broken by ID. Position therefore does not depend on which plugin registered first. Put stable text low and text that changes on every request high, so providers that cache the start of a prompt can reuse it. Section IDs must be unique across the final instruction, and `buildInstruction()` throws `InvalidConfiguration` on a duplicate, so prefix them with your plugin ID.

### Hide tools for some requests

Filter `tools` to take tools away from the model for a request. This plugin hides refunds from users on the free plan:

```ts
import { context, type Plugin } from "@beavory/core";

const planTools: Plugin = {
  id: "plan-tools",
  setup(beavory) {
    beavory.hook(context.prepare, (event, execution) => {
      const plan = (execution.context as { plan?: string } | null)?.plan;
      if (plan !== "free") return;
      return { ...event.payload, tools: event.payload.tools.filter(tool => tool.name !== "issue_refund") };
    });
  },
};
```

You can remove tools but not add them: a request that names a tool nobody registered fails with `UnknownTool`. Changing `model` here fails with `ModelContextIncompatible`; choose models in `model.select` instead. A hidden tool is still registered, so if the model calls it anyway from an earlier turn, `tool.before` is where you refuse it.

### Pass request data to hooks

`agent.generate(input, { context })` and `agent.stream(input, { context })` take a JSON object that every execution and decision hook reads as `execution.context`:

```ts
const result = await agent.generate("Refund order 42.", { context: { plan: "free", userId: "u-7" } });
```

Use it for facts your app knows and the model should not decide: the user's plan, their locale, a request ID. Give the Agent a `contextSchema` (a Zod schema) to check it: an invalid value rejects the call with `InvalidData` before anything runs, and hooks see the parsed value, defaults included. Without a schema any plain JSON object is accepted, and `execution.context` is `null` when no context was passed.

The context is saved in the checkpoint while the execution lives, so a resume or recovery, even in a new process, sees it without passing it again. Pass `context` to a continuation to replace it. It is not part of the conversation, but it is not transient either: every checkpoint the execution writes stores it, and they stay in the Thread's history (`listCheckpoints`, `getCheckpoint` and the HTTP checkpoint routes) until the Thread is deleted, and in the database until you `purge()` it. Only the `Terminal` checkpoint has `execution: null`. Do not put secrets in it. Hooks that run while the execution ends, such as `turn.end`, `tool.end` and `stream.end`, and `stream.error` handlers still see it.

### What context.prepare does not change

`context.prepare` changes only the request. The stored conversation stays as it was, so a section you add is not in the history and the next request starts from the original again. To change what is stored, use `message.prepare` for messages or `tool.result` for tool results.

## Handle input before the model sees it

`input.prepare` runs once when new input arrives, before it is stored and before the execution starts. Return one of the `InputDecision` helpers:

```ts
import { AssistantMessage, MessageCodec, input, InputDecision, type Plugin } from "@beavory/core";

const slashCommands: Plugin = {
  id: "slash-commands",
  setup(beavory) {
    beavory.hook(input.prepare, event => {
      const first = event.payload.messages[0]?.content[0];
      if (first?.type === "text" && first.text === "/help")
        return InputDecision.handled({
          output: [MessageCodec.encode(new AssistantMessage("Commands: /help, /reset"))],
        });
    });
  },
};
```

- `InputDecision.handled({ output })` answers without calling the model. The execution completes with `output`, which is stored; the input itself is not.
- `InputDecision.continue(messages)` replaces the input, for example to strip a prefix or attach metadata. What you return is what gets stored.
- `InputDecision.reject(error)` refuses the input. `agent.generate()` throws the error, built from the `ErrorInfo` you pass (use `errorInfo(new BeavoryError(code, message, { source: "application" }))`), and nothing is stored.
- Returning nothing keeps the input unchanged.
