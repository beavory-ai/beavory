---
title: State and effects
description: "Remember values between turns, and run outside work only once."
---

# State and effects

A plugin often has to remember something, or start work that must not happen twice.

## Keep state between turns

Hooks are functions, so a variable in your plugin is shared by every conversation at once. For values that belong to one conversation, define plugin state in `setup()` and read and update it from execution hooks:

```ts
import { tool, type Plugin, type PluginContext } from "@beavory/core";
import { z } from "zod";

const MAX_REFUNDS_PER_CONVERSATION = 3;

class RefundCounterPlugin implements Plugin {
  readonly id = "refund-counter";

  setup(beavory: PluginContext): void {
    const refunds = beavory.state.define({
      namespace: "refunds",
      version: 1,
      schema: z.object({ count: z.number().int() }),
      initial: { count: 0 },
    });
    beavory.hook(tool.before, (event, execution) => {
      if (event.payload.tool.name !== "issue_refund") return;
      const { count } = execution.state.get(refunds);
      if (count >= MAX_REFUNDS_PER_CONVERSATION)
        return { decision: "deny", reason: "This conversation has reached its refund limit." };
      execution.state.update(refunds, { count: count + 1 });
    });
  }
}
```

- State belongs to the Thread. Two refunds in one conversation see `count` 0, then 1. A new conversation, including each `agent.generate()` call without a Session, starts from `initial`.
- It is saved with the Thread's checkpoints, so it rewinds and forks with the conversation. The `schema` gives the value its type; `update()` parses each value with it and stores the parsed value, which must be JSON. A value that does not match throws `InvalidData` (`details.target: "state"`).
- It is available in transformation and decision hooks and in `turn.start`. Notifications and tools do not get it.
- When you change the shape, raise `version` and add `migrate` to read older data; without it, older data fails with `PluginStateIncompatible`. A schema changed without a new `version` makes reads of older data fail with `InvalidData`.

[State and recovery](../../docs/state/index.md) explains what is saved and when. For data that should not rewind with a conversation, such as an audit trail, use `beavory.storage.records`.

## Run external work once

A tool or hook that charges a card or starts a deploy must not do it twice if the process restarts halfway. Register the work as an effect with `defineEffect()` and run it with `context.effects.execute(definition, input, { key })`. Beavory saves that it started, saves the result in the Thread's checkpoints, and returns the saved result for the same key instead of running again, in this stream or any later one on the same Thread. Keys are once per Thread: to avoid duplicates across Threads, pass `key` or `operationId` to the external service as its own idempotency key. If it cannot know whether the work finished, it asks your `reconcile` function. The [Plugin reference](../../reference/plugin.md#effects) shows a complete deploy plugin.
