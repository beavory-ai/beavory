---
title: State and effects
description: "Let a plugin remember values, and run outside work only once."
---
# State and effects

A plugin often has to remember something: how many refunds a customer got, or which documents were already shown.

## Quickstart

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

State belongs to the Thread. Two refunds in one conversation see `count` 0, then 1. A new conversation, including each `agent.generate()` call without a Session, starts from `initial`.

## Save it with the conversation

A plugin often needs memory of its own that belongs to the conversation: how many turns ran, a running summary, which documents were already shown. Keep it in the Thread's checkpoints with `beavory.state.define()`. It then rewinds and forks together with the messages. A Zod `schema` describes the value, and the value's type comes from it:

```ts
import { turn, type Plugin, type PluginContext } from "@beavory/core";
import { z } from "zod";

class TurnCounterPlugin implements Plugin {
  readonly id = "turn-counter";

  setup(beavory: PluginContext): void {
    const counter = beavory.state.define({
      namespace: "turns",
      version: 1,
      schema: z.object({ turns: z.number().int() }),
      initial: { turns: 0 },
      fork: "reset", // a fork starts counting from zero
    });

    beavory.hook(turn.start, (_event, context) => {
      context.state.update(counter, previous => ({ turns: previous.turns + 1 }));
    });
  }
}
```

After one answer that called a tool and then replied, the Thread's current checkpoint holds `{ turns: 2 }`, and a fork of it holds `{ turns: 0 }`. Read the stored value from outside the plugin with `(await thread.snapshot()).state.pluginStates`.

- **Validation.** `initial` is checked when the state is defined, and every value you pass to `update()` is parsed with the schema; the parsed value (with defaults filled in) is what is stored, and it must be JSON. A value that does not match throws `InvalidData` with `details.target: "state"` and `details.namespace`, and the stored value stays as it was. Reads parse the stored value too, so `get()` never returns a value the type does not describe. A state schema must therefore accept its own output: `.trim()` and `.default()` are fine, a transform that changes the type is not and throws `InvalidConfiguration` when the state is defined.
- **When it is saved.** `update()` changes the value in memory; it is written with the next checkpoint. To write a checkpoint right away, call `await context.state.commit()`; it throws `UnsupportedBoundary` where an execution cannot commit.
- **Where you can use it.** `context.state` is available in `turn.start` and in execution hooks, such as transformations and decisions. Using a definition another plugin registered throws `RegistrationConflict`.
- **Forks.** `fork` is `"copy"` (the default), `"reset"` (back to `initial`), or a function that receives the value and the source and target Thread IDs and returns the fork's value, which is parsed like an update.
- **Changing the shape.** Raise `version` and add `migrate(value, fromVersion)` to upgrade stored values; what `migrate` returns is parsed with the schema. Without `migrate`, reading older data throws `PluginStateIncompatible`, and so does reading data from a newer version. If you change the schema without raising `version`, reading a value stored in the old shape throws `InvalidData`.

## State for one answer, a Session or an Agent

Not every value belongs to the whole conversation:

- **One answer or one turn.** `context.state.withOwner({ type: "stream", id: context.streamId })` (or `"turn"`) gives state that is dropped when the answer ends. Use it for scratch values, such as retries spent in this answer.
- **A Session or an Agent.** `context.state.owned({ type: "session", id })` (or `"agent"`) stores state outside checkpoints, for example a user's preference that should not rewind when they fork a conversation. It uses explicit compare-and-set:

```ts
import { turn, type Plugin } from "@beavory/core";
import { z } from "zod";

export const sessionTurnsPlugin: Plugin = {
  id: "session-turns",
  setup(beavory) {
    const sessionTurns = beavory.state.define({
      namespace: "session-turns",
      version: 1,
      schema: z.object({ turns: z.number().int(), lastTurnId: z.string().nullable() }),
      initial: { turns: 0, lastTurnId: null },
    });

    beavory.hook(turn.decision, async (event, context) => {
      const { turnId } = event.payload;
      if (!context.sessionId) return; // direct agent.generate() calls have no Session
      const usage = context.state.owned({ type: "session", id: context.sessionId });
      const current = await usage.read(sessionTurns); // { value, revision, version }
      if (current.value.lastTurnId === turnId) return; // counted before a crash
      await usage.update(sessionTurns, current.revision, { turns: current.value.turns + 1, lastTurnId: turnId });
      // → { value: { turns: 1, ... }, revision: 1 }, then { turns: 2, ... }, revision 2, ...
    });
  },
};
```

If another writer changed the value since your `read()`, `update()` throws `CommitConflict`; read again and retry. Owned state is not atomic with a Thread checkpoint, and neither forks nor `recover()` rewind it: a hook that runs again after a crash finds what it wrote the first time, which is why the example keeps the last `turnId`. The [Plugin reference](../../reference/plugin.md#plugin-state) lists every method.

For data that should not rewind with a conversation, such as an audit trail, use [records](../../docs/storage.md#records).

## Effects

A hook can run again after a crash. That is fine for a counter, but not for a payment.

A tool or hook that charges a card or starts a deploy must not do it twice if the process restarts halfway. Register the work as an effect with `defineEffect()` and run it with `context.effects.execute(definition, input, { key })`. Beavory saves that it started, saves the result in the Thread's checkpoints, and returns the saved result for the same key instead of running again, in this stream or any later one on the same Thread. Keys are once per Thread: to avoid duplicates across Threads, pass `key` or `operationId` to the external service as its own idempotency key. If it cannot know whether the work finished, it asks your `reconcile` function. The [Plugin reference](../../reference/plugin.md#effects) shows a complete deploy plugin.
