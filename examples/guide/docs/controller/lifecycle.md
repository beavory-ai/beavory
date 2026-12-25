---
title: Start and shut down
description: "Initialize a Controller once, and dispose it when the process stops."
---

# Start and shut down

A Controller starts plugins and opens storage, so it has a start and an end. Do both once per process.

## Initialize and shut down

The Controller has a short lifecycle with four steps:

| Step | Call | What happens |
| --- | --- | --- |
| Build | `new Controller({ id, agent, plugins, records })` | Checks the options, reserves the ID and binds the Agent. No I/O. |
| Start | `await controller.initialize()` | Sets up plugins in order, selects the storage backend, then emits the `ready` event. |
| Check | `controller.isReady()` | `true` from a successful `initialize()` until `dispose()` starts. |
| Stop | `await controller.dispose()` | Closes live Sessions, shuts down the Agent, emits `shutdown`, then disposes plugins and the default backend. |

Some rules follow from this:

- **Nothing works before `initialize()` resolves.** Every method except `isReady()` and `dispose()` throws `ControllerNotReady` until then, and so do direct `agent.generate()` calls on the bound Agent. After `dispose()` starts, they throw `Disposed`.
- **`initialize()` runs once.** Calling it again returns the same promise, so two parts of your app can both await it safely.
- **A failed setup cleans up after itself.** If a plugin's `setup()` throws, `initialize()` disposes the plugins already set up and rejects with that error. The Controller cannot be initialized again; build a new Agent and a new Controller.
- **`dispose()` never rejects because of your work.** It closes every live Session (discarding input still waiting in their queues and emitting `session.closed`), then shuts down the Agent. Executions still running are aborted; executions paused for input stay pending in storage so you can resume them later. Errors from closing Sessions or from `shutdown` hooks are reported as diagnostics. Calling `dispose()` again returns the same promise. A tool or a hook of a running execution must not await `controller.dispose()`, because `dispose()` waits for that execution. A hook that runs while an abort cancels an execution that waits for an answer may.
- **A disposed Controller is finished.** It cannot start again, and its Agent cannot join another Controller. Its ID becomes free for a new Controller once `dispose()` resolves.

Wrap your work in `try`/`finally`, as the [quickstart](index.md#quickstart) does, so `dispose()` runs even when setup or a request fails. In a server, call it from your shutdown handler. When you register the Controller on `@beavory/server`, the runtime initializes and disposes it for you.

If your application owns a database connection, close it after `dispose()` resolves, not before: disposing writes the final state of closed Sessions and aborted executions.
