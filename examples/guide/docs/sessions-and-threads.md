---
title: Sessions and threads
description: Hold a conversation with a Session. Queue messages, keep history in Threads, switch threads and models.
---

# Sessions and threads

A `Session` is one conversation: you send it messages and it streams the answers back. Its history lives in a `Thread`, so the agent remembers what was said earlier. Both come from a [Controller](controller.md), which you set up once per Agent.

A direct `agent.generate()` call forgets everything when it returns. A Session keeps the history for you, queues messages that arrive while the model is still answering, and remembers which model to use.

## Quickstart

Save this as `conversation.ts`:

```ts
import { Agent, Controller, stream, text } from "@tessar/core";
import { OpenAIChat } from "@tessar/openai";

const agent = new Agent({
  id: "assistant",
  model: new OpenAIChat({
    apiKey: process.env.OPENAI_API_KEY!,
    model: process.env.OPENAI_MODEL!,
  }),
});
const controller = new Controller({ id: "my-app", agent });

try {
  await controller.initialize();
  const session = await controller.createSession({
    threadId: "conversation-42",
    scope: { userId: "demo-user" },
  });

  let answers = 0;
  const done = new Promise<void>(resolve => {
    session.subscribe(event => {
      if (event.type === text.delta) process.stdout.write(event.payload.delta);
      if (event.type === stream.end && ++answers === 2) resolve();
      if (event.type === stream.error && event.payload.target !== "consumer") {
        console.error(event.payload.error.message);
        resolve(); // input queued behind a failed answer is discarded
      }
    });
  });

  await session.followUp("My name is Alex.");
  await session.followUp("What is my name?");
  await done;
} finally {
  await controller.dispose();
}
```

Run it with `node --env-file=.env conversation.ts`. The second answer uses your name, because both messages go to the same Thread.

You send the second message before the first answer is finished. That is fine: it waits in the Session's queue and starts when the first answer ends.

## When to use a Session

- Use a Session for anything a person or job continues over time: a chat tab, a support ticket, a background task.
- Use one Session per conversation. A Session runs one answer at a time, so concurrent conversations need separate Sessions. They can share one Controller.
- Use several Threads in one Session for a "new chat" button: the Session stays, and you switch which history it continues.
- Skip the Session for a one-off prompt, or when you already store the history yourself. Call the [Agent](agents.md) directly.

## Send messages

`followUp()` takes a string, a message or an array of messages. It resolves with a receipt `{ id, threadId }` as soon as the input is queued, not when the model answers. Read the answer from events with `session.subscribe()`; [Streaming](streaming.md) lists them and shows how to render from `session.state.get()`.

- Queued input runs in order, each with the model that was selected when you queued it.
- If an answer fails, stops or is cancelled, input still waiting behind it is discarded. A `session.input.discarded` event tells you which.
- `session.isIdle()` is `true` when nothing is running or queued.

The queue has a size limit; past it, `followUp()` throws `InputQueueFull`. See the [Session reference](../reference/session.md#followup).

## Start, switch and fork threads

```ts
await session.thread.create({ title: "Billing question" }); // creates and selects it
await session.thread.switch("conversation-42");             // back to the earlier one

const history = await session.thread.getHistory({ limit: 20 });
console.log(history.items.length);

const copy = await session.thread.fork({ id: "conversation-42-what-if" });
```

- Create and switch need an idle Session. Wait for the current answer, or call `session.abort()`, first.
- Thread operations run one at a time. Await each one before you call `followUp()`; input sent while one is pending throws `SessionBusy`.
- `fork()` copies a Thread so you can try another direction without changing the original. It does not select the copy; call `switch()` for that. [State and checkpoints](state-and-checkpoints.md#fork-a-conversation) explains what a fork copies.
- Every Thread a Session reads or creates is filtered by the Session's `scope`.

`session.thread` also lists, renames, soft-deletes and purges Threads. The returned `Thread` handle reads history, checkpoints and execution records; see the [Thread reference](../reference/thread.md).

## Switch models

The Session holds the model for future input:

```ts
console.log(session.model.get()); // for example "openai/gpt-4.1"

await session.model.switch("gpt-4.1-mini");      // same provider and connection
await session.model.switch("openai/gpt-4.1");    // a full providerId/modelId
await session.model.setEffort("low");            // if the provider supports effort levels
```

`session.model.list()` shows the models the Controller knows. A bare model ID keeps the current provider; use a full `providerId/modelId` to change provider. Input already queued keeps the model it was queued with.

Plugins can veto a model or Thread switch; see [Plugins and hooks](../plugins/plugins-and-hooks.md).

## Answer, stop and close

```ts
await session.resume({ interruptId, value: true }); // answer a paused tool
await session.abort("user pressed stop");           // cancel the current answer
await session.dispose();                            // close this Session
```

- When a tool or hook pauses to ask for input, the Session emits `stream.suspended`. Answer with `session.resume()`. Queued input waits until then. [Tools](tools.md) shows a tool that asks.
- `abort()` cancels running or paused work on the selected Thread and discards queued input.
- `dispose()` throws `SessionBusy` while an answer is running, so call `abort()` first. `controller.dispose()` closes every Session for you.

After a restart, a restored Session does not continue unfinished work by itself. [State and checkpoints](state-and-checkpoints.md) shows how to resume or recover it.

## Next

| Goal | Start here |
| --- | --- |
| Render answers as they stream | [Streaming](streaming.md) |
| Resume a paused or interrupted answer after a restart | [State and checkpoints](state-and-checkpoints.md) |
| Keep Sessions in a database | [Storage](../integrations/storage.md) |
| Serve Sessions over HTTP | [Serve agents over HTTP](server/index.md) |
| Set up plugins and storage | [Controller](controller.md) |

For every method and error, see the [Session reference](../reference/session.md) and the [Thread reference](../reference/thread.md).
