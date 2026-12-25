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

## Limit how often a tool runs

Search tools and paid APIs cost money per call, and a model can call them again and again. This plugin sets a limit for each answer:

```ts
// tool-limit.ts
import { tool, ToolDecision, type Plugin, type PluginContext } from "@beavory/core";
import { z } from "zod";

/** The most calls of each tool in one answer, by tool name. */
export type ToolLimits = Readonly<Record<string, number>>;

export class ToolLimitPlugin implements Plugin {
  readonly id = "tool-limit";
  private readonly limits: ReadonlyMap<string, number>;

  constructor(limits: ToolLimits) {
    this.limits = new Map(Object.entries(limits));
  }

  setup(beavory: PluginContext): void {
    const calls = beavory.state.define({
      namespace: "calls",
      version: 1,
      schema: z.record(z.string(), z.number().int()),
      initial: {},
    });

    beavory.hook(tool.before, (event, execution) => {
      const { name } = event.payload.tool;
      const limit = this.limits.get(name);
      if (limit === undefined || !event.streamId) return;

      // State owned by the stream starts empty for every answer.
      const answer = execution.state.withOwner({ type: "stream", id: event.streamId });
      const used = answer.get(calls)[name] ?? 0;
      if (used >= limit)
        return ToolDecision.deny(`${name} can run ${limit} times per answer. Answer with what you have.`);
      answer.update(calls, previous => ({ ...previous, [name]: used + 1 }));
    });
  }
}
```

```ts
new ToolLimitPlugin({ web_search: 5, fetch_page: 10 })
```

At the limit, the model reads the reason and answers with what it already has. That is the difference from the Agent's [`maxToolCalls`](../../docs/agents/index.md#limits), which ends the whole run. `withOwner({ type: "stream" })` starts the count again for every answer; without it, the limit would hold for the whole conversation.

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

## Remember facts across conversations

State ends with its conversation. For facts that must be there next week, in a new conversation, use [records](../../docs/storage.md#records). This plugin gives the model a `remember` tool and shows it the saved facts in every later conversation with the same user:

```ts
// user-memory.ts
import { buildInstruction, context, createTool, defineRecord, type Plugin, type PluginContext } from "@beavory/core";
import { z } from "zod";

const PLUGIN_ID = "user-memory";
const MEMORY_ORDER = 500;
const MAX_NOTES = 50;
const MAX_NOTE_LENGTH = 300;

const userContext = z.object({ userId: z.string().min(1) });
const note = defineRecord({ namespace: `${PLUGIN_ID}:notes`, schema: z.object({ text: z.string() }) });

export class UserMemoryPlugin implements Plugin {
  readonly id = PLUGIN_ID;

  setup(beavory: PluginContext): void {
    const { records } = beavory.storage;
    records.define(note);
    const notesOf = async (userId: string) =>
      (await records.list(note, { scope: { userId }, limit: MAX_NOTES })).items.map(item => item.data.text);

    beavory.tools.register(createTool({
      name: "remember",
      description: "Save one lasting fact about the user, such as a preference. Do not save secrets.",
      inputSchema: z.object({ fact: z.string().min(1).max(MAX_NOTE_LENGTH) }),
      contextSchema: userContext,
      exclusive: true, // two calls in one turn would both see room for the last note
      execute: async ({ fact }, { context: { userId } }) => {
        const notes = await notesOf(userId);
        if (notes.includes(fact)) return "Already saved.";
        if (notes.length >= MAX_NOTES) return "Memory is full. Nothing was saved.";
        await records.append(note, { scope: { userId }, data: { text: fact } });
        return "Saved.";
      },
    }));

    beavory.hook(context.prepare, async (event, execution) => {
      const notes = await notesOf(userContext.parse(execution.context).userId);
      if (!notes.length) return;
      return {
        ...event.payload,
        instructions: buildInstruction([
          ...event.payload.instructions.sections,
          {
            id: PLUGIN_ID,
            order: MEMORY_ORDER,
            content: ["What you know about this user:", ...notes.map(text => `- ${text}`)].join("\n"),
          },
        ]),
      };
    });
  }
}
```

Tell Beavory who the user is with `context`:

```ts
await agent.generate("I'm vegetarian.", { context: { userId: "ana" } });
// the model calls remember({ fact: "Vegetarian" })

await agent.generate("Suggest a dinner.", { context: { userId: "ana" } });
// the instructions now end with: What you know about this user: - Vegetarian
```

- One plugin adds both the tool and the hook, so an application gets the whole feature from one line in `plugins`.
- `userId` comes from your application, never from the model, and every read and write uses it as the `scope`. One user cannot see the facts of another. A call without a `userId` is rejected with `InvalidData`.
- Records need a [database](../../integrations/storage.md) to survive a restart.
- Records cannot be changed or deleted one by one. If users must be able to edit their facts, keep them in a table of your own and use the same hook and tool.

> [!WARNING]
> Saved facts become instructions in later conversations. A user can only affect their own conversations this way, but do not let these facts decide permissions or prices.

## Effects

A tool that sends an email or charges a card must not do it twice, even when the model asks twice or the process restarts halfway. Register that work as an **effect**: Beavory runs it once for each key in a conversation and keeps the result.

This plugin sends each receipt once:

```ts
// receipts.ts
import { createTool, defineEffect, type HookSpec, type Plugin, type PluginContext } from "@beavory/core";
import { z } from "zod";

export interface MailService {
  send(mail: { orderId: string; email: string; idempotencyKey: string }): Promise<{ id: string }>;
  /** The mail sent with this key, or null when none was. */
  find(idempotencyKey: string): Promise<{ id: string } | null>;
}

declare module "@beavory/core" {
  interface EventMap {
    "receipt.sent": HookSpec<{ orderId: string; receiptId: string }>;
  }
}

export class ReceiptPlugin implements Plugin {
  readonly id = "receipts";
  private readonly mail: MailService;

  constructor(mail: MailService) {
    this.mail = mail;
  }

  setup(beavory: PluginContext): void {
    const sendReceipt = defineEffect({
      id: "receipts:send",
      version: 1,
      inputSchema: z.object({ orderId: z.string(), email: z.string() }),
      outputSchema: z.object({ id: z.string() }),
      execute: (input, { key }) => this.mail.send({ ...input, idempotencyKey: key }),
      reconcile: async ({ key }) => {
        const receipt = await this.mail.find(key);
        return receipt ? { status: "completed", output: receipt } : { status: "safeToRetry" };
      },
    });
    beavory.effects.register(sendReceipt);

    beavory.tools.register(createTool({
      name: "send_receipt",
      description: "Email the receipt of an order to the customer.",
      inputSchema: z.object({ orderId: z.string(), email: z.string() }),
      execute: async (input, context) => {
        const receipt = await context.effects.execute(sendReceipt, input, { key: `receipt:${input.orderId}` });
        await context.events.emit("receipt.sent", { orderId: input.orderId, receiptId: receipt.id });
        return `Receipt ${receipt.id} was sent.`;
      },
    }));
  }
}
```

The model may call `send_receipt` for order 42 again in the same conversation. The second call gets the saved result, and no second email is sent.

1. Beavory saves that the work with this key is about to start, then calls `execute`.
2. It saves the output. A later call with the same key returns it without running `execute`.
3. If the process stopped in between, nobody knows whether the email went out. The next call asks `reconcile`, which looks it up with the same key.

> [!WARNING]
> A key counts within one conversation. To avoid a second email from another conversation, the mail service must also check the key you send it, as `idempotencyKey` does here.

An error from `execute` is saved too: the same key fails again with the same error. Use a new key when a new try is allowed. The [Plugin reference](../../reference/plugin.md#effects) has every rule.

## Make it your own

| You want to | Start from | Change |
| --- | --- | --- |
| Give each customer a monthly budget | `ToolLimitPlugin` | Keep the count in a table of your own, by customer and month |
| Remember a project's decisions instead of a user's facts | `UserMemoryPlugin` | Use `projectId` in place of `userId` |
| Open a ticket, start a deploy or charge a card once | `ReceiptPlugin` | Replace the mail service, and build the key from the order, commit or invoice |
