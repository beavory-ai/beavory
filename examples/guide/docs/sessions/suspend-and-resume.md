---
title: Suspend and resume
description: "Pause an answer to ask a person, and continue it later, even after a restart."
---

# Suspend and resume

In a conversation, the person who approves may answer in a minute or next week. With storage, a Session keeps the question until then: your process can restart in between, and another process can take the answer.

## Quickstart

The tool asks for approval, and the Session tells you with `stream.suspended`. You answer with `session.resume()`:

```ts
import { Agent, Controller, stream, text } from "@beavory/core";
import { createTool } from "@beavory/core/tool";
import { OpenAIChat } from "@beavory/openai";
import { z } from "zod";

const refundOrder = createTool({
  name: "refund_order",
  description: "Refund an order after a person approves.",
  inputSchema: z.object({ orderId: z.string() }),
  payloadSchema: z.object({ question: z.string() }),
  responseSchema: z.boolean(),
  execute: ({ orderId }, context) => context.suspend({ question: `Refund order ${orderId}?` }),
  resume: (approved, { orderId }) => (approved ? `Refunded order ${orderId}.` : "The refund was declined."),
});

const agent = new Agent({
  id: "support",
  model: new OpenAIChat({ apiKey: process.env.OPENAI_API_KEY!, model: process.env.OPENAI_MODEL! }),
  tools: { refund_order: refundOrder },
});
const controller = new Controller({ id: "support-app", agent });
await controller.initialize();
const session = await controller.createSession();
await session.thread.create();

session.subscribe(text.delta, event => process.stdout.write(event.payload.delta));
session.subscribe(stream.end, () => void controller.dispose());
session.subscribe(stream.suspended, async event => {
  const { interrupt } = event.payload;
  if (interrupt?.definitionId !== "refund_order") return;
  console.log(interrupt.payload?.question); // "Refund order 42?"
  await session.resume({ interrupt, value: true }); // your UI asks the person here
});

await session.followUp("Please refund order 42.");
```

The answer continues where it stopped: `resume` of the tool runs with `true`, the model reads its result, and the rest of the text arrives at the same subscribers.

How a tool asks is explained in [Ask from a tool](../agents/suspend-and-resume.md#ask-from-a-tool). A [plugin hook](../../plugins/plugins-and-hooks/suspend-and-resume.md) can ask too; the Session handles both the same way.

## Wait across a restart

This script asks for approval before it publishes a report, then exits. A second run, in a new process, answers the question and the same answer continues. Save it as `approve.ts`:

```ts
import { Agent, Controller, stream, text } from "@beavory/core";
import { createTool } from "@beavory/core/tool";
import { LibsqlStoragePlugin } from "@beavory/libsql";
import { OpenAIChat } from "@beavory/openai";
import Database from "libsql";
import { z } from "zod";

const publishReport = createTool({
  name: "publish_report",
  description: "Publish a report. Asks the user for approval first.",
  inputSchema: z.object({ reportId: z.string() }),
  payloadSchema: z.object({ question: z.string() }),
  responseSchema: z.boolean(),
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
        console.log("\nWaiting for approval:", event.payload.interrupt?.payload);
        console.log(`Answer with: node --env-file=.env approve.ts ${session.id} yes`);
        resolve();
      }
      if (event.type === stream.end || event.type === stream.error) resolve();
    });
  });

  const pending = session.state.get().interrupt; // restored from storage
  if (pending) await session.resume({ interrupt: pending, value: answer === "yes" });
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

Here is what happens across the two processes:

1. **First run.** The model calls `publish_report`. The tool's `execute()` returns `context.suspend(...)` instead of a result. Beavory writes a checkpoint with cause `Suspended` that records the pending tool call and the question, emits `stream.suspended`, and the script prints the Session ID and exits. `dispose()` leaves the paused answer in the database.
2. **Second run.** `getSession(id)` restores the Session with its selected Thread. Its snapshot is rebuilt from the database, so `session.state.get().interrupt` holds the question, `{ question: "Publish r-1?" }`.
3. `resume({ interrupt, value: true })` checks `true` against `responseSchema`, marks the question answered and writes a `Resumed` checkpoint. The tool's `resume()` runs with the answer and the original input; `execute()` does not run again.
4. The model receives `Published r-1.` as the tool result and writes its final reply, which streams to the terminal and ends with `stream.end`.

The history now holds four messages: your request, the assistant's tool call, the tool result, and the final answer.

The second run works because three things are the same as in the first: the database, the Agent `id` and the model's `connectionId`. [Restore a Session after a restart](index.md#what-must-match-and-what-to-do-next) explains why each matters.

## Find a waiting question

| You have | Read the question from |
| --- | --- |
| A live subscription | `event.payload.interrupt` of `stream.suspended` |
| The Session, for example after a page reload or a restart | `session.state.get().interrupt` |
| Its ID, for example from a link in an email | `thread.getInterrupt(id)` |
| Nothing yet, for example on an admin page | `thread.listInterrupts({ status: "pending" })` |

An interrupt has the question in `payload`. Its `responseJsonSchema` is the JSON Schema of the expected answer, so a UI can build a form from it. When the Agent can ask several questions, check `definitionId` first; TypeScript then knows the type of `payload` and of the `value` you must send.

## Rules for an answer

- **It is checked first.** A `value` that doesn't match the `responseSchema` rejects with `InvalidData`. The question stays open, so the person can try again.
- **It counts once.** A second answer to the same question throws `AlreadyResumed`.
- **`resume()` returns when the answer is accepted**, not when the Agent is done. The rest arrives as events and ends with `stream.end`. Await `resume()` before you call anything else on the Session, or that call throws `SessionBusy`.
- **It can use other options.** `resume()` takes the call options of `followUp()`, such as `model` or `limits`, for the rest of this answer. Without `model`, it continues with the model it started with.
- **A "no" is an answer too.** Send it, and let the tool's `resume` tell the model. `session.abort()` cancels the whole answer instead.

## While a question waits

- New messages wait in the [queue](messages.md#message-queue) and are answered after the paused answer has ended.
- The Session counts as idle, so you can switch to another Thread. The question stays with its own Thread.
- `session.dispose()` and `controller.dispose()` leave the question in storage.
- Nothing holds the Thread, so any process with the same database, Agent `id` and model connection can take the answer. [Restore after a restart](index.md#restore-after-a-restart) explains what must match.

To answer from a browser, use the [client](../client/sessions.md#suspend-and-resume).
