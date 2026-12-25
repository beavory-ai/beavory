---
title: Add plugins
description: "Register plugins on a Controller, and attach or detach them while it runs."
---

# Add plugins

Plugins add tools, rules and logging to every run of the Agent. The Controller sets them up and cleans them up.

## Register plugins

Pass plugins to the constructor. `initialize()` runs each plugin's `setup()` in array order, so a plugin can rely on registrations made by the ones before it:

```ts
import { Agent, Controller, session as sessionEvents, type Plugin } from "@beavory/core";
import { LoggerPlugin } from "@beavory/logger";

declare const supportAgent: Agent;

const audit: Plugin = {
  id: "audit",
  setup(beavory) {
    beavory.hook(sessionEvents.created, (_event, context) => {
      console.log("session created:", context.session.id, context.session.scope());
    });
  },
};

const app = new Controller({
  id: "support-app",
  agent: supportAgent,
  plugins: [new LoggerPlugin(), audit],
});
await app.initialize();
```

During `setup()` a plugin can register tools, hooks, model providers, plugin state, its own Agents and one storage backend. Every registration has a kind and an ID, and IDs must be unique across the whole Controller. The Agent's own tools count too: a plugin that registers a tool named like one of the Agent's tools makes `initialize()` throw `RegistrationConflict`, and so does a second plugin with the same `id`. What a plugin can register is in [Plugins and hooks](../../plugins/plugins-and-hooks/index.md) and the [Plugin reference](../../reference/plugin.md).

### Attach and detach while running

A ready Controller can gain or lose plugins without a restart:

```ts
await app.plugins.detach("audit"); // runs the plugin's disposers
await app.plugins.attach(audit);   // runs setup() again
```

New executions see the change. An execution already running keeps the set of plugins, tools and hooks it started with until it ends, so detaching a plugin never pulls a tool out from under a model that is about to call it. `detach()` with an unknown ID does nothing. If an attached plugin's `setup()` throws, its registrations are rolled back and the error is rethrown.

The plugin set also matters when work continues later. A paused or interrupted execution records which tools, providers and decision hooks it ran with. When you resume or recover it, those must still be registered with the same versions; otherwise it rejects with `ResumeIncompatible`. Detaching a plugin with a `tool.before` hook, for example, prevents resuming an execution that started while it was attached. See [What must match to continue](../sessions/recovery.md#what-must-match-to-continue).
