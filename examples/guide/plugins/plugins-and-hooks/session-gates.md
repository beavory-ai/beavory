---
title: Session gates
description: "Allow or refuse switching, forking, renaming and deleting."
---

# Session gates

Not everything happens inside a run. These hooks guard what users do with their conversations.

## Gate Session and Thread operations

The operation gates are decision hooks for actions your app or a client takes outside a run: changing a Session's model, switching, forking, renaming or deleting a Thread. They accept `allow` and `deny`. A denial throws `OperationDenied` with your reason to the caller:

```ts
import { thread, type Plugin } from "@beavory/core";

const keepThreads: Plugin = {
  id: "keep-threads",
  setup(beavory) {
    beavory.hook(thread.beforeDelete, () => ({ decision: "deny", reason: "Threads are kept for audits." }));
  },
};
// await session.thread.delete("t-1") → throws OperationDenied: Threads are kept for audits.
```

The context of these hooks has `session` or `thread`, and the payload says which Thread and what change. Use them for rules about data, not for authentication: who may call the operation at all is your server's job.
