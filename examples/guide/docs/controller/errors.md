---
title: Controller errors
description: "The errors you get when a Controller is used in the wrong order, and how to fix them."
---

# Controller errors

Most of these errors point to a setup mistake, so you see them once during development.

## Errors you may see

These are the errors that come from using the Controller in the wrong order or with the wrong objects. Each is a `BeavoryError` with a `code`; check it with `error.code`.

| Code | When | What to do |
| --- | --- | --- |
| `ControllerNotReady` | You called a method, or `agent.generate()` on a bound Agent, before `initialize()` resolved. | Await `initialize()` first. |
| `Disposed` | You used the Controller or one of its Sessions after `dispose()` started, or called `initialize()` after `dispose()`. | Build a new Agent and Controller. |
| `AgentAlreadyBound` | The Agent already belongs to another Controller. | Build a new Agent. |
| `RegistrationConflict` | Another live Controller has this `id`; two plugins or tools share an ID; a Session or Thread ID already exists; or a second storage backend was registered. | Use unique IDs; register one backend. |
| `InvalidTransition` | You attached a storage plugin, or detached the one in use, after `initialize()`. | Choose storage before `initialize()`. |
| `SessionAgentMismatch` | `getSession()` found a Session that belongs to another Agent ID. | Restore it with the Controller of that Agent. |
| `ModelContextIncompatible` | `getSession()` found a stored model connection that differs from the current one. | Keep a fixed `connectionId` on your model. |
| `InvalidConfiguration` | A scope has a value that is not a string, finite number or boolean, or a `limit` is outside 1 to 200. | Fix the argument. |

The full list is in the [Errors reference](../../reference/errors.md).
