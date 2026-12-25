---
title: Suspend and resume
description: "Pause a run to ask a person, then continue it with the answer."
---

# Suspend and resume

Some actions need a person's yes: a refund, a deploy, an email to a customer. An Agent can pause in the middle of a run, hand you the question, and continue from the same point when you have the answer. A paused run costs nothing: no model request is open and no tool is running.

## Quickstart

This agent cancels an order only after a person agrees. The question and the answer go through the terminal:

```ts
// cancel.ts
import { createInterface } from "node:readline/promises";
import { Agent } from "@beavory/core";
import { createTool } from "@beavory/core/tool";
import { OpenAIChat } from "@beavory/openai";
import { z } from "zod";

const cancelOrder = createTool({
  name: "cancel_order",
  description: "Cancel an order after the customer confirms.",
  inputSchema: z.object({ orderId: z.string() }),
  payloadSchema: z.object({ question: z.string() }), // what the person sees
  responseSchema: z.boolean(), // what the person answers
  execute: ({ orderId }, context) => context.suspend({ question: `Cancel order ${orderId}?` }),
  resume: (confirmed, { orderId }) =>
    confirmed ? { orderId, cancelled: true } : "The customer kept the order.",
});

const shop = new Agent({
  id: "shop-assistant",
  model: new OpenAIChat({ apiKey: process.env.OPENAI_API_KEY!, model: process.env.OPENAI_MODEL! }),
  instructions: "You help customers with their orders. Use cancel_order to cancel one.",
  tools: { cancel_order: cancelOrder },
});

let result = await shop.generate("Please cancel order 42.");

while (result.status === "suspended" && result.interrupt?.definitionId === "cancel_order") {
  const terminal = createInterface({ input: process.stdin, output: process.stdout });
  const answer = await terminal.question(`${result.interrupt.payload?.question} (yes/no) `);
  terminal.close();
  result = await shop.generate({ resume: { interrupt: result.interrupt, value: answer === "yes" } });
}

console.log(result.status); // "completed"
for (const part of result.messages.at(-1)?.content ?? []) if (part.type === "text") console.log(part.text);
```

Run it with `node --env-file=.env cancel.ts` in a project set up as in [Installation](../installation.md).

```text
generate("Please cancel order 42.")
  model asks for cancel_order -> execute() returns context.suspend(...)
  -> status "suspended", interrupt { question: "Cancel order 42?" }

generate({ resume: { interrupt, value: true } })
  resume(true, { orderId: "42" }) -> tool result -> model answers
  -> status "completed"
```

It is one run in two calls. `result.messages` of the second call holds the whole run, also the messages from before the pause.

## Two places to ask

| Ask from | When | Shown in |
| --- | --- | --- |
| The tool, with `context.suspend()` | You wrote the tool, and it always needs an answer | [Ask from a tool](#ask-from-a-tool) |
| A plugin hook | The rule covers several tools, tools you did not write, or only some calls, such as refunds over $100 | [Ask from a plugin](../../plugins/plugins-and-hooks/suspend-and-resume.md) |

Your application answers both in the same way.

## Ask from a tool

A tool can pause the execution and wait for an answer, for example to get approval before it changes something. Return `context.suspend(payload)` from `execute`; when the answer arrives, `resume` runs instead of `execute`. `payloadSchema` checks the payload and `responseSchema` checks the answer. A tool must declare `responseSchema` to suspend: without it, `context.suspend` does not exist, a suspension returned anyway fails the call with `InvalidConfiguration`, and a tool with `resume` makes `createTool` throw `InvalidConfiguration`. `context.suspend` takes the `payloadSchema` input. Without `payloadSchema`, call `context.suspend()` with no argument: the interrupt payload is `null`, and passing a payload is a type error and fails the tool with `InvalidData`:

```ts
const cancelOrder = createTool({
  name: "cancel_order",
  description: "Cancel an order after the customer confirms.",
  inputSchema: z.object({ orderId: z.string() }),
  payloadSchema: z.object({ question: z.string() }),
  responseSchema: z.boolean(),
  execute: ({ orderId }, context) => context.suspend({ question: `Cancel order ${orderId}?` }),
  resume: async (confirmed, { orderId }) => {
    if (!confirmed) return "The customer kept the order.";
    await orders.cancel(orderId); // orders is your data access
    return { orderId, cancelled: true };
  },
});
```

Add it to the Agent's `tools` as usual, here `{ check_stock: checkStock, cancel_order: cancelOrder }`. The execution then ends its current step with status `"suspended"`, and your application shows the question and sends the answer back:

```ts
import { stream } from "@beavory/core";

const result = await shop.generate("Please cancel order 42.");

if (result.status === "suspended" && result.interrupt?.definitionId === "cancel_order") {
  console.log(result.interrupt.payload); // { question: "Cancel order 42?" }, typed { question: string } | null
  const confirmed = true; // from your UI
  const continued = shop.stream({ resume: { interrupt: result.interrupt, value: confirmed } });
  for await (const event of continued) {
    if (event.type === stream.end) console.log(event.payload.status); // "completed"
  }
}
```

What happens:

1. `execute` returns the suspension. Beavory saves a pending request, called an **interrupt**, with your payload, and the stream emits `stream.suspended` with `payload.interrupt`. Its `definitionId` is the tool's alias in `tools` and narrows the interrupt: `payload` becomes the `payloadSchema` output and `resume`'s `value` must be the `responseSchema` input ([Types from your Agent](../../reference/agent.md#types-from-your-agent)). `generate()` returns with `status: "suspended"`, `interrupt` set and `messages` holding what the execution produced so far: here only the assistant's tool call.
2. `shop.stream({ resume })` checks the answer with `responseSchema` and returns a new stream for the same execution. `shop.generate({ resume })` does the same and returns the outcome. It starts with `stream.resumed`, then `tool.start` and `tool.end` for the waiting call, then the model's next turn.
3. `resume(answer, input, context)` turns the answer into the tool result. It receives the original parsed input, so you don't have to put it in the payload. `execute` never runs a second time.

The final `stream.end` carries the messages of the whole execution, including the messages from before the pause.

- **An invalid answer** is rejected without changing anything: the stream from `stream({ resume })` emits `stream.error` with the code `InvalidData`, and the interrupt stays pending, so you can ask again and resume with a corrected value.
- **Ask again** by returning `context.suspend(...)` from `resume`, for example when the answer is empty. A new interrupt with a new ID replaces the old one.
- **Without `resume`**, the checked answer itself is the tool result, and it is checked against `outputSchema` if you declared one.
- **Where the wait lives.** A standalone Agent keeps the waiting execution in memory: it survives as long as the process, and `agent.abort(streamId)` or `agent.shutdown()` cancels it. The `signal` of the call that asked does not. To wait across a restart, use a [Controller](../controller.md) with [storage](../../integrations/storage.md) and answer with `session.resume({ interrupt, value })`; see [Sessions: suspend and resume](../sessions/suspend-and-resume.md). If you change the tool's name or schemas while an interrupt is pending, resuming fails with `ResumeIncompatible`.

To require approval for tools you did not write, such as [workspace tools](../../plugins/workspace-tools/index.md), pause from a `tool.before` hook instead; see [Plugins and hooks](../../plugins/plugins-and-hooks/suspend-and-resume.md#ask-a-person-before-a-tool-runs).

## Handle several kinds of questions

An execution that waits for a person ends with status `"suspended"` and an `interrupt`: a tool that called `context.suspend()` ([Ask the user](#ask-from-a-tool)) or a plugin hook that suspended ([Ask a person before a tool runs](../../plugins/plugins-and-hooks/suspend-and-resume.md#ask-a-person-before-a-tool-runs)). Answer it with `{ resume: { interrupt, value } }`. The interrupt's type lists each tool with a `responseSchema` by its alias, and each declared plugin interruption by its id, so `switch (interrupt.definitionId)` narrows its `payload` and the `value` it takes:

```ts
const result = await shop.generate("Cancel order 42, and email the customer.");
switch (result.interrupt?.definitionId) {
  case "cancel_order":
    console.log(result.interrupt.payload?.question);
    await shop.generate({ resume: { interrupt: result.interrupt, value: true } });
    break;
  case "tool-approval:confirm":
    await shop.generate({ resume: { interrupt: result.interrupt, value: { approved: false } } });
}
```

Passing an answer of another interruption, or an interrupt from storage that has not been narrowed, is a type error. See [Types from your Agent](../../reference/agent.md#types-from-your-agent).

## Give up on a question

A paused run waits until someone answers. If nobody will, cancel it:

```ts
if (result.status === "suspended") await shop.abort(result.streamId, { reason: "No answer" });
```

A timeout or a closed request does not cancel it: the `signal` of the first call stops counting once the question is stored. After `abort()`, the question can't be answered any more.

## How long a question waits

| The Agent runs | The question is kept | Answer it with |
| --- | --- | --- |
| Alone, as on this page | In memory, until the process stops | `agent.generate({ resume })` or `agent.stream({ resume })` |
| In a [Controller](../controller.md) with [storage](../storage.md#choose-storage) | In the database, also across restarts | The same, or `session.resume()` in a [Session](../sessions/suspend-and-resume.md) |
| Behind the [server](../server/index.md) | As in its Controller | `resume()` of the [client](../client/sessions.md#suspend-and-resume) |
