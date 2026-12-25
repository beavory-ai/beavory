---
title: Users and processes
description: "Serve many users from one Controller, and run more than one process."
---

# Users and processes

One Controller is enough for all users of an Agent. What you need is a way to keep their conversations apart.

## Serve many users

One Controller serves every conversation of its Agent, for every user. You do not build a Controller per user or per request. Separate users with **scopes** instead:

```ts
async function openConversation(userId: string, sessionId?: string) {
  const scope = { userId };
  if (sessionId) return app.getSession(sessionId, { scope });
  return app.createSession({ scope, threadId: crypto.randomUUID() });
}
```

A scope is a small JSON object of strings, numbers or booleans, such as `{ userId, orgId }`. Beavory stores it on each Session and Thread and filters every read by it:

- `getSession(id, { scope })` returns `null` for a Session outside the scope.
- `listSessions({ scope })` and `session.thread.list()` only return records that contain every key and value of the scope.
- A Session reads and creates Threads only inside its own scope; switching to a Thread outside it throws `ThreadNotFound`.

A scope is a filter, not authentication. Beavory trusts whatever scope you pass. Your application decides who the caller is and which scope they may use, for example by taking `userId` from a verified session cookie rather than from the request body. On `@beavory/server`, the `scope` function of your [auth options](../server/auth.md) does this for every request.

Give each concurrent conversation its own Session. A Session runs one answer at a time and queues the rest, so sharing one Session between two browser tabs makes each tab wait for the other. Sessions are cheap: they are a stored record plus an in-memory queue.

### More than one process

With a database backend, several processes can share the same Controller ID, Agent ID and database, for example behind a load balancer. Each process builds its own Controller. Keep in mind:

- Live state is per process. A Session's queue, subscribers and `state.get()` snapshot live in the process that holds the handle. Route every request for one Session to the same process, or restore it with `getSession()` where the request lands.
- Only one process may write a Thread at a time. An answer started on a Thread that already has an active answer fails with `ThreadBusy`, and Beavory backs this with a lease, so two processes starting at the same moment cannot both win: the loser gets `OwnerActive`. See [Ownership and leases](../storage/leases.md#ownership-and-leases).
- The in-memory backend cannot be shared between processes at all.
