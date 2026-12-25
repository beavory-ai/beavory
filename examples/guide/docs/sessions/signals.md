---
title: Signals
description: "Give the answer that is being written new information."
---

# Signals

A new message waits until the current answer is done. A signal reaches the Agent while it is still working.

## Send information to a running answer

`followUp()` starts a new answer after the current one. To add information to the answer that is running now, such as "the build finished" while the Agent waits on CI, send a signal to the Thread instead:

```ts
await session.sendSignal({ content: "The CI checks have passed." });
```

The model sees the signal as a user message before its next request. If the Thread is idle, the signal starts a new answer, like `followUp()`. `session.sendSignal()` targets the selected Thread and throws `ThreadNotSelected` without one; it is the same as `agent.sendSignal({ threadId })`, which needs a live Session that has that Thread selected. [Signals of an Agent](../agents/signals.md) lists the rules.

## Signal or new message

| | `session.sendSignal()` | `session.followUp()` |
| --- | --- | --- |
| While an answer runs | The model sees it before its next request | Waits in the [queue](messages.md#message-queue) |
| When nothing runs | Starts an answer | Starts an answer |
| If the current answer fails | Belongs to that answer | Is discarded with `session.input.discarded` |
| Good for | A finished build, a price that changed, "I meant order 43" | The next question |

## Mark where it comes from

A signal reads like a message from the user. Give it a tag, so the model can tell a system notice from something the person typed:

```ts
await session.sendSignal({
  content: "Order 42 was delivered at 14:05.",
  tagName: "notification",
  attributes: { source: "carrier" },
});
```

The model receives:

```text
<notification source="carrier">
Order 42 was delivered at 14:05.
</notification>
```

With `persist: false`, the model sees the signal for the rest of this answer, but it is not saved in the history.
