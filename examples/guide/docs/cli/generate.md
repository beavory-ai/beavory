---
title: Generate files
description: "Add agents, tools, Controllers, Sessions, plugins and graphs."
---

# Generate files

`beavory generate` writes one new file that follows the same structure as the rest of your project.

## Add files

`beavory generate <kind> <name>` writes one new file. `g` is short for `generate`:

```sh
npx @beavory/cli g agent researcher
npx @beavory/cli g tool web-search
```

```text
Created src/agents/researcher.ts. Import and use it in your project.
Created src/tools/web-search.ts. Import and use it in your project.
```

Every generator follows the same rules:

- **Run it from the project root.** The CLI checks that the current folder has a valid `package.json`; otherwise it stops with `Run generators from a project root containing a valid package.json.` It does not check that the project uses Beavory, so you can generate into any project that has the packages the file imports.
- **One kind, one folder.** The file goes to `src/<kind>s/<name>.ts`: `src/agents`, `src/tools`, `src/controllers`, `src/sessions`, `src/plugins` or `src/graphs`. Missing folders are created.
- **Names are lowercase kebab-case.** The name becomes the file name and the ID inside the file, and its PascalCase or camelCase form names the export: `web-search` gives `webSearchTool`, `audit-log` gives `AuditLogPlugin`.
- **Nothing is overwritten.** If the file exists, the command fails with `EEXIST: file already exists` and leaves it as it is.
- **Nothing is registered.** The CLI does not edit `src/main.ts` or any other file. Import the new export and pass it where it belongs yourself.

| Kind | Writes | Export | Use it by |
| --- | --- | --- | --- |
| `agent` | `src/agents/<name>.ts` | `create<Name>Agent(model)` returns an `Agent` typed with its ID | Calling it with a model, such as an `OpenAIChat` |
| `tool` | `src/tools/<name>.ts` | `<name>Tool`, made with `defineTool()` | Adding it to an Agent's `tools` |
| `controller` | `src/controllers/<name>.ts` | `create<Name>Controller({ agent, plugins? })` returns a `Controller` typed by its Agent | Calling `initialize()` before use and `dispose()` when done |
| `session` | `src/sessions/<name>.ts` | `create<Name>Session(controller, options?)` returns a `Promise` of a `Session` typed by the Controller's Agent | Passing an initialized Controller |
| `plugin` | `src/plugins/<name>.ts` | `<Name>Plugin`, a class implementing `Plugin` | Passing an instance to a Controller's `plugins` |
| `graph` | `src/graphs/<name>.ts` | `<name>Graph`, a `Graph` | Registering it on a `Beavory` runtime or calling `run()` |

`--type` and `--event` apply only to plugins. Any other kind stops with `--type and --event are only supported for plugins.`, and an unknown kind with `Unsupported component kind: <kind>.`.

### Agents

```ts
import { Agent, type ModelSelection } from "@beavory/core";

export function createResearcherAgent(model: ModelSelection) {
  return new Agent({ id: "researcher", model, instructions: "You are a helpful assistant." });
}
```

The Agent ID is the name you gave. Agent IDs must be unique in a process, so call the factory once and share the Agent. Replace the instructions, and add `tools` to the options. The factory takes the model as an argument, so several Agents can share one model connection. It has no return type annotation, so the Agent keeps the types TypeScript infers from its options: its ID and, once you add them, its `tools` and `contextSchema`.

### Tools

```ts
import { defineTool } from "@beavory/core/tool";
import { z } from "zod";

export const webSearchTool = defineTool({
  name: "web-search",
  description: "TODO: Describe this tool.",
  inputSchema: z.object({ input: z.string() }),
  execute: ({ input }) => {
    // TODO: Implement the tool using the validated input.
    return { input };
  },
});
```

The template echoes its input. Write a `description` that tells the model when to call the tool, replace `inputSchema` with the arguments you need and implement `execute`. Then add it to an Agent: the key in `tools` is the name the model sees, for example `tools: { web_search: webSearchTool }`. See [Tools](../agents/tools/index.md).

### Controllers and Sessions

```ts
import { Controller, type Agent, type Plugin } from "@beavory/core";

// A accepts any Agent, like Controller itself, and keeps that Agent's types.
export function createMainController<A extends Agent<any, any, any>>(options: { agent: A; plugins?: readonly Plugin[] }) {
  return new Controller({ id: "main", ...options });
}
```

```ts
import type { Agent, Controller, SessionOptions } from "@beavory/core";

// A keeps the Agent's types on the Session that createSession returns.
export function createChatSession<A extends Agent<any, any, any>>(controller: Controller<A>, options: SessionOptions = {}) {
  return controller.createSession(options);
}
```

Use them together like this:

```ts
import { createMainController } from "./controllers/main.js";
import { createChatSession } from "./sessions/chat.js";

const controller = createMainController({ agent });
await controller.initialize();
const session = await createChatSession(controller, { scope: { userId: "user-42" } });
await session.thread.create({ title: "Conversation" });
// Subscribe to the session, then send messages with session.followUp().
```

Both factories are generic over the Agent, so the Controller and its Sessions keep the Agent's types: when the Agent has a `contextSchema`, `session.followUp()` requires a matching `context`, and tool events are typed by the Agent's tools. You never write the type argument; TypeScript infers it from the `agent` you pass.

Without an `id` in the options, each call creates a Session with a new ID. A Session needs a Thread before you send it messages: create one, as above, or pass `threadId` in the options to create and select one at once. See [Sessions](../sessions/index.md).

### Plugins

`--type` chooses one of six templates. All of them implement the same `Plugin` interface; they differ in what `setup()` registers:

| `--type` | `setup()` | Constructor |
| --- | --- | --- |
| `basic` (default) | Nothing yet: a `TODO` | None |
| `tool` | `beavory.tools.register(tool)` | A `Tool` |
| `hook` | `beavory.hook(<event>, handler)` | None. Needs `--event`. |
| `provider` | `beavory.models.register(provider)` | A `ModelProviderRegistration` |
| `storage` | `beavory.storage.register(backend)` | A `StorageBackend` |
| `capability` | `beavory.registry.register(kind, id, value)` | A capability kind and value |

A hook plugin needs `--event` with a built-in event name, such as `tool.before` or `context.prepare`:

```sh
npx @beavory/cli g plugin guard --type hook --event tool.before
```

```ts
import type { Plugin, PluginContext } from "@beavory/core";

export class GuardPlugin implements Plugin {
  readonly id = "guard";

  setup(beavory: PluginContext): void {
    // Use beavory.defer() for resources this plugin creates.
    beavory.hook("tool.before", (event) => {
      // TODO: Handle this lifecycle event.
    });
  }
}
```

The handler depends on what kind of event you chose. For an event that transforms its payload, such as `context.prepare`, `input.prepare` or `tool.result`, the handler returns `event.payload` unchanged, so the plugin changes nothing until you edit it. For other events, the handler does nothing: a notification such as `tool.start` only watches, and a decision such as `tool.before` lets the run continue when the handler returns nothing.

`--type hook` without `--event` stops with `Hook plugins require --event <event>.`, an unknown event with `Unsupported hook event: <event>.`, and `--event` on another type with `--event is only supported for hook plugins.`. [Events and hooks](../../reference/events-and-hooks.md) lists every event; [Plugins and hooks](../../plugins/plugins-and-hooks/index.md) explains what a hook can return.

The comment in each template is a reminder: resources the plugin creates itself, such as a timer or a file handle, should be released with `beavory.defer()`. Objects you pass into the constructor, such as a storage backend, stay yours to close.

### Graphs

```sh
npx @beavory/cli g graph review
```

```ts
import { END, Graph, last } from "@beavory/graph";
import { z } from "zod";

export const reviewGraph = new Graph({ id: "review", state: { topic: last(z.string().optional()), summary: last(z.string().optional()) } })
  .node("prepare", (state) => ({ topic: state.topic ?? "review" }))
  .node("finish", (state) => ({ summary: `Finished ${state.topic}` }))
  .edge("prepare", "finish")
  .edge("finish", END)
  .start("prepare");
```

A generated project does not include `@beavory/graph`, so this command prints what to do instead of changing your project:

```text
Created src/graphs/review.ts.
Install @beavory/graph: npm install @beavory/graph
Then register it in src/index.ts with a store: new Beavory({ agents: [...], graphs: [{ graph: reviewGraph, store: new MemoryGraphStore() }] }) (MemoryGraphStore from @beavory/graph; use a database graph store to keep runs)
```

`Beavory` comes from `@beavory/server`, which you also install. The next section shows the full `src/index.ts`. [Graphs](../graph/index.md) explains how to give the nodes real work, such as calling an Agent.
