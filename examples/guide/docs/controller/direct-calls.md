---
title: Direct Agent calls
description: "Call an Agent that belongs to a Controller without a Session."
---

# Direct Agent calls

You don't need a Session for every call. A one-off question can go to the Agent itself, and still use the Controller's plugins and storage.

## Call the Agent directly once attached

A bound Agent can still be called directly, without a Session:

```ts
const result = await supportAgent.generate("Summarize ticket 4821.", { scope: { userId: "user-17" } });
console.log(result.status, result.threadId);
```

Once an Agent belongs to a Controller, these calls run inside it:

- They throw `ControllerNotReady` until `initialize()` resolves, so initialize the Controller first.
- They use the Controller's plugins, so the logger logs them and plugin tools are available.
- Each call creates a new Thread in the Controller's storage, with the `scope` you pass. `result.threadId` names it, and a Session in the same scope can read it with `session.thread.get(result.threadId)`. The Thread is not attached to any Session.
- They do not queue behind Session work and do not remember earlier direct calls. For a conversation, use a Session.

This is useful for one-off jobs that should still be logged and stored, such as a nightly summary, next to the conversations your Sessions hold.
