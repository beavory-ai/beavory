---
title: Signals
description: "Give a running Agent new information without starting over."
---

# Signals

A run can take minutes. When something changes meanwhile, such as a finished build or a correction from the user, you don't have to cancel and start again: send the Agent a signal.

## Send a signal

A **signal** adds a user message to an execution that is already running, for example when a webhook reports that CI has finished while the agent is still working:

```ts
await agent.sendSignal({
  streamId: "review-42",
  content: "The CI checks have passed.",
  tagName: "notification",
  attributes: { source: "ci" },
});
```

The model sees the signal before its next request. If a tool is running, that is after the tool finishes. With `tagName`, the content is wrapped in an XML element, which helps the model tell your notices apart from what the user typed:

```text
<notification source="ci">
The CI checks have passed.
</notification>
```

- The `await` confirms Beavory accepted the message, not that the model has read or answered it.
- A signal accepted before the execution finishes is never dropped. If the model has already given its final answer, the execution takes another turn so the model can respond to the signal.
- After the execution has ended, `sendSignal()` throws `StreamNotFound`. Start a new execution, or use a Session, which queues new messages for you.
- Signals become part of the conversation that the model sees, but not of `result.messages`. With `persist: false`, the model still sees the message for the rest of the execution, but it is not saved in the Thread's history.
- In a Session, target the conversation with `threadId` instead of `streamId`; the Session must be open.

All options are in the [Agent reference: sendSignal()](../../reference/agent.md#sendsignal).
