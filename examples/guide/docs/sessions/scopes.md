---
title: Users and scopes
description: "Keep each user's conversations apart."
---

# Users and scopes

When many people use the same Agent, one user must not see another's conversations. A scope marks who a Session belongs to.

## Scopes and users

A scope tags a Session, and every Thread it creates, with fields such as the user or organization:

```ts
const session = await controller.createSession({ scope: { orgId: "acme", userId: "user-17" } });
await session.thread.create();

console.log(session.scope()); // { orgId: "acme", userId: "user-17" }
```

Every Thread operation of the Session is filtered by its scope: `list()` only returns matching Threads, and `switch()`, `get()` and `getHistory()` do not see others. `controller.getSession(id, { scope })` returns `null` for a Session outside the scope you pass. Scope values must be strings, finite numbers or booleans.

A scope is a filter, not access control. Beavory trusts the scope you give it, so derive it from your authenticated user, never from user input. On `@beavory/server`, the `scope` function of your [auth options](../server/auth.md) does this for each request. [Serve many users](../controller/users-and-processes.md#serve-many-users) covers the patterns.
