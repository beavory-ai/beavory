---
title: Results and messages
description: "Read the answer, usage and status of a run, and pass earlier messages to continue a conversation."
---

# Results and messages

Every run returns the same result object, whether you wait for it with `generate()` or read it from the last event of `stream()`. This page shows what is in it, and how to use its messages for the next call.

## Read the output

`result.messages` is an array of messages, in the order the execution produced them. Each message has a `role` and a `content` array of parts:

```ts
// [
//   { role: "assistant", content: [{ type: "tool-call", toolCallId: "call_1", toolName: "get_order", arguments: { orderId: "42" } }] },
//   { role: "tool", toolCallId: "call_1", content: [{ type: "data", data: { orderId: "42", status: "shipped", eta: "Friday" } }] },
//   { role: "assistant", content: [{ type: "text", text: "Order 42 has shipped and should arrive on Friday." }] },
// ]
```

There is no single `text` field, because an execution can produce text in several messages: a short note before a tool call, then the answer. To get the answer, read the text parts of the last assistant message:

```ts
import type { StreamOutcome } from "@beavory/core";

function answerText(result: StreamOutcome): string {
  const last = result.messages.at(-1);
  if (last?.role !== "assistant") return "";
  return last.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("");
}
```

This helper reads only the last message, which holds the answer of a completed execution. It returns an empty string when the execution stopped or paused after a tool call, because then the last message is a tool result or a tool call, not an answer.

The other fields of the result:

- `messages` doesn't include your input. Keep it if you want to [continue the conversation](#continue-a-conversation).
- `usage.metrics` has token counts summed over all model requests, such as `usage.metrics.outputTokens.knownTotal`. A count is `null` when the provider didn't report it; see [Read token usage](streaming.md#read-token-usage).
- `threadId` and `streamId` identify the conversation and the execution, for example to resume a paused one.
- `reason` says why the execution stopped, for example `"MaxTurns"`, and is `null` when it completed.
- `startedAt` and `endedAt` are ISO timestamps; `endedAt` is `null` while the execution is suspended.
- `interrupt` is the pending question when `status` is `"suspended"`, and `error` describes a failure.
- `output` is the parsed structured output when the call passed an [`outputSchema`](../../reference/agent.md#agentcalloptions), and `null` otherwise. See [Structured output](structured-output.md).

Messages can also hold `reasoning` parts from reasoning models, and `image`, `audio` or `file` parts. The [Messages reference](../../reference/messages.md) lists them.

## Continue a conversation

Every `generate()` and `stream()` call starts a new conversation with no memory of earlier calls. To continue, pass the earlier messages with the new one:

```ts
import { HumanMessage } from "@beavory/core";

const question = new HumanMessage("Name one planet.");
const first = await agent.generate(question);
if (first.status !== "completed") throw new Error(`First answer ${first.status}`);
const next = await agent.generate([
  question,
  ...first.messages,
  new HumanMessage("How far is it from the Sun?"),
]);
console.log(next.status);
```

`first.messages` holds only the messages the execution produced: assistant messages, tool calls and tool results. It doesn't include your input, so add the question yourself, or the model sees an answer with no question. It doesn't include [signals](signals.md#send-a-signal) either.

Each call still starts a new Thread, the record of one conversation, and nothing is kept after the call returns. If you do this for every message, switch to a [Session](../sessions/index.md): it stores the history, queues messages that arrive while the model is still answering, and with [storage](../../integrations/storage.md) survives a restart. Message classes and content parts are in the [Messages reference](../../reference/messages.md).
