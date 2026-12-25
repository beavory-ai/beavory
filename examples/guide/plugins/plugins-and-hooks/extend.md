---
title: Agents, models and storage
description: "Bring an Agent, a model provider or a database in a plugin, and let plugins work together."
---

# Agents, models and storage

A plugin is not limited to hooks and tools. It can bring whole parts of an application, and share them with other plugins.

## Bring another Agent

Some features need an Agent of their own: a researcher, a reviewer, a translator. A plugin can own that Agent and give the main Agent one tool to call it:

```ts
// researcher.ts
import { createTool, type Agent, type Plugin, type PluginContext } from "@beavory/core";
import { z } from "zod";

export class ResearcherPlugin implements Plugin {
  readonly id = "researcher";
  private readonly researcher: Agent;

  constructor(researcher: Agent) {
    this.researcher = researcher;
  }

  setup(beavory: PluginContext): void {
    beavory.agent.register(this.researcher);

    beavory.tools.register(createTool({
      name: "research",
      description: "Ask a researcher to look into one question. Give it all the facts it needs.",
      inputSchema: z.object({ question: z.string() }),
      execute: async ({ question }, { signal }) => {
        const result = await this.researcher.generate(question, { signal });
        if (result.status !== "completed") throw new Error(`The research ${result.status}.`);
        return result.messages
          .flatMap(message => message.role === "assistant" ? message.content : [])
          .flatMap(part => part.type === "text" ? [part.text] : [])
          .join("");
      },
    }));
  }
}
```

```ts
const researcher = new Agent({
  id: "researcher",
  model,
  instructions: "Research the question with your tools. Answer in five sentences and name your sources.",
  tools: { web_search: webSearch },
});

new Controller({ id: "app", agent, plugins: [new ResearcherPlugin(researcher)] });
```

- `beavory.agent.register()` ties the Agent to the plugin: it is shut down with the plugin, and other hooks can find it with `context.registry.get("agent", "researcher")`.
- The researcher gets nothing from the main Agent: no conversation, tools or hooks. It knows only the question.
- To get data instead of text, or to show its progress, see [Agents as tools](../../docs/agents/tools.md#agents-as-tools).

**Make it your own.** Call the Agent from a hook instead of a tool to make a step the model cannot skip: for example, a translator that rewrites every tool result in [`tool.result`](hooks.md#rewrite-results-with-toolresult).

## Bring a model provider

Register a provider to choose models by name, such as `"local/llama3"`, in a call, a Session or a hook. `create` receives the name after the slash. This one connects any service that speaks the OpenAI API, here a local Ollama:

```ts
import type { Plugin, PluginContext } from "@beavory/core";
import { OpenAIChat } from "@beavory/openai";

class LocalModelsPlugin implements Plugin {
  readonly id = "local-models";

  setup(beavory: PluginContext): void {
    beavory.models.register({
      id: "local",
      create: model => new OpenAIChat({
        providerId: "local",
        api: "chat-completions",
        connectionId: "local-ollama",
        baseURL: "http://localhost:11434/v1",
        apiKey: "not-used",
        model,
      }),
    });
  }
}
```

```ts
await agent.generate("Summarize this ticket.", { model: "local/llama3" });
```

- `id` and the adapter's `providerId` must be the same.
- `api: "chat-completions"` is the API most compatible services have. Without it, the adapter calls the Responses API.
- `connectionId` names the connection. Keep it the same across restarts, so stored Sessions can be opened again.
- For a service with an API of its own, write a `ModelAdapter`. [Model providers](../../reference/model-provider.md#usage-example) has a small one that runs.

**Make it your own.** Combine it with a `model.select` hook to send short follow-up turns to a cheap local model and the rest to a large one; see [Choose the model](hooks.md#choose-the-model-with-modelselect).

## Bring a database

The storage plugins of Beavory register a backend the same way yours can. A Controller has one backend, and it must be registered in `setup()`:

```ts
import type { Plugin, PluginContext, StorageBackend } from "@beavory/core";

class StoragePlugin implements Plugin {
  readonly id = "storage";
  private readonly backend: StorageBackend;

  constructor(backend: StorageBackend) {
    this.backend = backend;
  }

  setup(beavory: PluginContext): void {
    beavory.storage.register(this.backend);
  }
}
```

For libSQL, PostgreSQL or MongoDB, use the [ready-made plugins](../../integrations/storage.md). For another database, implement `StorageBackend` and check it with `storageConformance()`, the same tests the official backends pass; see [Reference: Storage](../../reference/storage.md).

## Let plugins work together

Two plugins should not import each other: an application may use only one of them. They can meet in two ways.

### Announce that something happened

Emit an event of your own when other plugins may want to react. `ReceiptPlugin` in [Effects](state.md#effects) declares `receipt.sent` in `EventMap` and emits it from its tool. Any plugin can listen, without knowing who sends it:

```ts
const receiptMetrics: Plugin = {
  id: "receipt-metrics",
  setup(beavory) {
    beavory.hook("receipt.sent", event => {
      metrics.increment("receipts_sent", { order: event.payload.orderId }); // metrics is your client
    });
  },
};
```

- Inside a tool or an execution hook, use `context.events.emit()`. Outside a run, for example in a timer, use `beavory.emit()`.
- An event is a message, not a request: nothing waits for an answer, and an error in a listener does not stop the run.
- The model may call the tool twice, and then the event is sent twice, although the effect ran once. Use `receiptId` to count each receipt once.

### Share a service

Register a value when other plugins need to ask it something. One plugin provides it, and any hook reads it from `context.registry`:

```ts
// shop-hours.ts
import { tool, ToolDecision, type Plugin, type PluginContext } from "@beavory/core";

export interface ShopHours {
  isOpen(at: Date): boolean;
}

declare module "@beavory/core" {
  interface CapabilityMap {
    "shop.hours": ShopHours;
  }
}

/** Shares the opening hours with every other plugin. */
export class ShopHoursPlugin implements Plugin {
  readonly id = "shop-hours";
  private readonly hours: ShopHours;

  constructor(hours: ShopHours) {
    this.hours = hours;
  }

  setup(beavory: PluginContext): void {
    beavory.registry.register("shop.hours", "main", this.hours);
  }
}

/** Uses the opening hours without knowing which plugin provides them. */
export class CallbackPolicyPlugin implements Plugin {
  readonly id = "callback-policy";

  setup(beavory: PluginContext): void {
    beavory.hook(tool.before, (event, { registry }) => {
      if (event.payload.tool.name !== "book_callback") return;
      const hours = registry.get("shop.hours", "main");
      if (hours && !hours.isOpen(new Date()))
        return ToolDecision.deny("The shop is closed. Offer a callback tomorrow.");
    });
  }
}
```

```ts
plugins: [
  new CallbackPolicyPlugin(),
  new ShopHoursPlugin({ isOpen: at => at.getUTCHours() >= 8 && at.getUTCHours() < 18 }),
]
```

- `CapabilityMap` gives the kind its type, so `registry.get()` returns `ShopHours | undefined`. Start the kind with your plugin's name, so it does not clash with another package.
- Read it in the hook, not in `setup()`. Every plugin is ready by then, so their order in `plugins` does not matter.
- Handle `undefined`: the other plugin may not be installed.

**Make it your own.** Share a feature-flag client, a price list or a tenant's settings, and keep every policy plugin free of the code that loads them.

## Every part a plugin can add

| Part | Learn it in |
| --- | --- |
| Hooks | [Hooks](hooks.md) |
| Tools | [Remember facts across conversations](state.md#remember-facts-across-conversations) |
| Questions for a person | [Suspend and resume](suspend-and-resume.md) |
| State, records and effects | [State and effects](state.md) |
| Agents, models, storage, events and services | This page |
| Cleanup | [Setup and cleanup](index.md#setup-and-cleanup) |
