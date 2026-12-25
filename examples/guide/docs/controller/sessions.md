---
title: Create and restore Sessions
description: "Create, restore and list the conversations of an Agent."
---

# Create and restore Sessions

Every conversation starts at the Controller. It creates new Sessions, finds stored ones and lists them for your UI.

## Create, restore and list Sessions

The Controller is where Sessions come from:

```ts
const scope = { userId: "user-17" };

const chat = await app.createSession({
  threadId: "ticket-4821", // creates this Thread and selects it
  scope,
  metadata: { channel: "web" },
});

// Later, for example in another request or after a restart with storage:
const restored = await app.getSession(chat.id, { scope });
if (!restored) throw new Error("No such conversation for this user");

const page = await app.listSessions({ scope, limit: 20 });
console.log(page.items.map(record => [record.id, record.selectedThreadId]), page.nextCursor);
```

`createSession()` stores a new Session and returns a live handle. Its options are all optional:

- `id`: the Session ID. Beavory generates one if you omit it. An ID that exists throws `RegistrationConflict`.
- `threadId`: creates a new Thread with this ID and selects it. A Thread that exists throws `RegistrationConflict`. Without `threadId` the Session has no Thread yet, and `followUp()` throws `ThreadNotSelected` until you call `session.thread.create()` or `session.thread.switch()`.
- `scope`: key-value pairs, such as `{ userId: "user-17" }`, that filter every Thread the Session reads or creates. See [Serve many users](users-and-processes.md#serve-many-users).
- `model`: the model this Session starts with. Defaults to the Agent's model.
- `metadata`: JSON you want stored with the Session, such as the channel it came from. Read it back with `session.metadata()`.

`getSession(id, { scope })` restores a stored Session with its selected Thread and model, ready for new input. It returns `null` when the Session does not exist or does not match `scope`, so a user cannot open another user's Session by guessing its ID, as long as you pass their scope. It throws instead of returning `null` when the stored Session cannot be used here:

- `SessionAgentMismatch`: the Session belongs to an Agent with another `id`.
- `ModelContextIncompatible`: the stored model connection no longer matches. With `OpenAIChat`, set a fixed `connectionId`, or each process gets a new random one. See [State and checkpoints](../sessions/restore.md#what-must-match-and-what-to-do-next).
- `ThreadNotFound`: the Session's selected Thread was deleted.

A restored Session never continues unfinished work by itself. If the process stopped while an answer was running or waiting for approval, you decide whether to resume, recover or abort it; see [Restore after a restart](../sessions/restore.md).

`listSessions()` returns stored records for this Controller's Agent, 50 per page by default and at most 200; pass `nextCursor` back as `cursor` for the next page. They are plain records (`id`, `scope`, `metadata`, `selectedThreadId`, `selectedModel`, timestamps), not live handles: call `getSession()` to work with one. A typical use is a "recent conversations" sidebar.
