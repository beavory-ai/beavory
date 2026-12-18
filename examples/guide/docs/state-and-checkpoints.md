---
title: State and checkpoints
description: What Tessar saves while an agent runs, and how to resume or recover a conversation after a pause, a restart or a crash.
---

# State and checkpoints

Tessar saves a conversation's progress as it runs. Each save is a **checkpoint**: a snapshot of the Thread's messages and of where the current answer stands, written at a safe point such as after a model reply or a tool result. Because of checkpoints, an answer can wait days for a user's approval, survive a restart, or be forked to try another direction.

By default checkpoints live in memory and disappear with the process. Add a storage plugin to the [Controller](controller.md) and they survive restarts.

## Quickstart: resume after a restart

This script asks for approval before it publishes a report, then exits. A second run, in a new process, answers the question and the same answer continues. Save it as `approve.ts`:

```ts
import { Agent, Controller, stream, text } from "@tessar/core";
import { createTool } from "@tessar/core/tool";
import { LibsqlStoragePlugin } from "@tessar/libsql";
import { OpenAIChat } from "@tessar/openai";
import Database from "libsql";
import { z } from "zod";

const publishReport = createTool({
  name: "publish_report",
  description: "Publish a report. Asks the user for approval first.",
  inputSchema: z.object({ reportId: z.string() }),
  resumeSchema: z.boolean(),
  execute: ({ reportId }, context) => context.suspend({ question: `Publish ${reportId}?` }),
  resume: (approved, { reportId }) => (approved ? `Published ${reportId}.` : "The user declined."),
});

const agent = new Agent({
  id: "publisher",
  model: new OpenAIChat({
    connectionId: "primary-openai", // must stay the same across restarts
    apiKey: process.env.OPENAI_API_KEY!,
    model: process.env.OPENAI_MODEL!,
  }),
  tools: { publish_report: publishReport },
});
const database = new Database("./state.db");
const controller = new Controller({
  id: "publisher-app",
  agent,
  plugins: [new LibsqlStoragePlugin({ database })],
});

const [savedSessionId, answer] = process.argv.slice(2);
try {
  await controller.initialize();
  const session = savedSessionId
    ? await controller.getSession(savedSessionId)
    : await controller.createSession();
  if (!session) throw new Error("Session not found");
  if (!session.thread.getId()) await session.thread.create();

  const settled = new Promise<void>(resolve => {
    session.subscribe(event => {
      if (event.type === text.delta) process.stdout.write(event.payload.delta);
      if (event.type === stream.suspended) {
        console.log("\nWaiting for approval:", event.payload.interrupt.payload);
        console.log(`Answer with: node --env-file=.env approve.ts ${session.id} yes`);
        resolve();
      }
      if (event.type === stream.end || event.type === stream.error) resolve();
    });
  });

  const pending = session.state.get().interrupt; // restored from storage
  if (pending) await session.resume({ interruptId: pending.id, value: answer === "yes" });
  else await session.followUp("Publish report r-1.");
  await settled;
} finally {
  await controller.dispose();
  database.close();
}
```

Run it twice:

```sh
node --env-file=.env approve.ts
node --env-file=.env approve.ts SESSION_ID yes
```

The first run stops at the approval question and prints the Session ID. The second run restores the Session, finds the pending question and answers it. The tool's `resume()` runs, the model sees `Published r-1.` and writes its final reply. The tool's `execute()` does not run again.

## What is saved

| Saved | Read it with |
| --- | --- |
| Messages, including tool calls and results | `session.thread.getHistory()` |
| Checkpoints: a snapshot after each step, including where a running answer stands | `thread.listCheckpoints()` |
| Execution records: each answer (a Stream), its turns, model attempts and tool calls | `thread.listStreams()`, `listTurns()`, `listModelAttempts()`, `listToolExecutions()` |
| Pending questions from paused tools or hooks | `session.state.get().interrupt`, `thread.listInterrupts()` |
| The Session: its scope, selected Thread and model | `controller.listSessions()` |
| [Plugin state](#plugin-state) | The plugin's own hooks |

Some things are **not** saved:

- Input queued with `followUp()` that has not started yet. It lives in the Session's memory, and a crash loses it.
- `state.changed` snapshots and `session.state.get()`. They are built from events for rendering; a restored Session rebuilds them once from storage.
- Your `subscribe()` observers. Subscribe again after you restore a Session.

To inspect a Thread:

```ts
const thread = await session.thread.get("conversation-42");
if (thread) {
  const checkpoints = await thread.listCheckpoints({ limit: 10 });
  const failedTools = await thread.listToolExecutions({ status: "failed" });
  console.log(checkpoints.items.length, failedTools.items.length);
}
```

Lists return `{ items, nextCursor }`; pass `cursor` to read the next page. [Storage](../integrations/storage.md#read-stored-data) shows more queries.

## Restore a Session after a restart

Restoring needs the same storage, the same Agent `id` and the same model connection:

- Build the Controller with the same storage plugin and database.
- Give the Agent the same `id`. A Session belongs to one Agent; restoring it with another throws `SessionAgentMismatch`.
- Set a fixed `connectionId` on your model, as the quickstart does. Without it, `OpenAIChat` makes a new one each run, and `getSession()` throws `ModelContextIncompatible`.

`controller.getSession(id, { scope })` then returns the Session with its selected Thread and model. Unfinished work does not continue by itself. Check what is waiting and decide:

| `session.state.get()` after restore | What happened | What to do |
| --- | --- | --- |
| `status: "idle"` | Nothing was running. | Send new input with `followUp()`. |
| `status: "suspended"` with an `interrupt` | A tool or hook paused for input. | `session.resume({ interruptId, value })` |
| Another status, such as `"running"` | The process stopped while the answer was running. | `session.recover({ streamId })`, or `session.abort()` to drop it |

Until you resume, recover or abort, new `followUp()` input on that Thread waits in the queue.

## Resume a paused answer

A tool pauses by returning `context.suspend(payload)`; a hook pauses with a `suspend` decision. Tessar saves the question as a checkpoint and emits `stream.suspended`. Answer it with:

```ts
await session.resume({ interruptId, value: true });
```

- The answer is checked against the tool's `resumeSchema`. An invalid answer rejects, and the question stays pending so the user can try again.
- The answer continues with the original model and options, unless you pass `model`.
- `resume()` resolves once the answer is admitted. Events continue on your subscription.

[Tools](tools.md) shows how to write a tool that asks.

## Recover after a crash

If the process stops while an answer is running, its Thread still shows that answer as active. Find it and recover it:

```ts
const thread = await session.thread.get(session.thread.getId()!);
const { activeStreamId } = await thread!.snapshot();
if (activeStreamId) await session.recover({ streamId: activeStreamId });
```

Recovery continues from the last checkpoint. What happens next depends on where the answer stopped:

- **Between steps:** the answer simply continues.
- **Waiting for a model reply:** Tessar cannot know whether the provider finished, so it only calls the model again if a `model.recover` hook returns `retry`. The plugin with that hook must already be attached when the answer starts. Without it, `recover()` rejects with `RecoveryRequired`; call `abort()` to drop the answer.
- **Running tools:** a tool may already have changed something outside Tessar. A tool with `recovery` gets its `reconcile()` asked what happened. A tool without it is never guessed: the answer ends as cancelled with the reason `ToolOutcomeUnknown`.
- **Paused for input:** the pending question is emitted again as `stream.suspended`; answer it with `resume()`.

The crashed process held the Thread for up to 30 seconds. If you recover sooner, `recover()` rejects with `OwnerActive`; try again shortly.

Checkpoints do not make outside actions happen exactly once. For a payment or a deploy, give the tool a `recovery` with an idempotency key, or run the action as an effect; see [createTool](../reference/create-tool.md) and [Plugin](../reference/plugin.md).

## Fork a conversation

```ts
const checkpoints = await thread!.listCheckpoints({ limit: 5 });
const forkable = checkpoints.items.find(item => item.forkable);
const fork = await session.thread.fork({ id: "what-if", atCheckpointId: forkable?.id });
await session.thread.switch(fork.id);
```

A fork copies a Thread at a checkpoint (`atCheckpointId`), a message (`atMessageId`) or its current state. The new Thread gets the messages, instructions, metadata and plugin state, and remembers its parent. Execution records stay with the original. A fork point must not have tool calls still waiting for results; `forkable` tells you which checkpoints qualify.

## Plugin state

A plugin can keep its own state in the Thread's checkpoints. It then rewinds and forks together with the conversation:

```ts
import { turn, type Plugin, type PluginContext } from "@tessar/core";

class TurnCounterPlugin implements Plugin {
  readonly id = "turn-counter";

  setup(tessar: PluginContext): void {
    const counter = tessar.state.define<{ turns: number }>({
      namespace: "turns",
      schemaVersion: 1,
      initial: { turns: 0 },
    });

    tessar.hook(turn.start, (_event, context) => {
      context.state.update(counter, previous => ({ turns: previous.turns + 1 }));
    });
  }
}
```

The value is saved with the next checkpoint. Use `fork` to choose what a forked Thread gets, and `migrate` when you change `schemaVersion`. The [Plugin reference](../reference/plugin.md#plugin-state) covers state scoped to one answer and state owned by a Session or Agent.

## Next

| Goal | Start here |
| --- | --- |
| Store state in libSQL, PostgreSQL or MongoDB | [Storage](../integrations/storage.md) |
| Write a tool that asks for approval | [Tools](tools.md) |
| Pause from a hook, or retry a model call on recovery | [Plugins and hooks](../plugins/plugins-and-hooks.md) |
| Hold a conversation and switch threads | [Sessions and threads](sessions-and-threads.md) |

For every method, see the [Thread](../reference/thread.md), [Session](../reference/session.md) and [Storage](../reference/storage.md) references.
