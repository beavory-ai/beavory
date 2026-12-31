---
title: Controller
description: The Controller owns one Agent, its plugins and storage lifecycle, and creates and restores Sessions.
---

# Controller

A `Controller` owns one [Agent](agent.md). It initializes its plugins and opens its storage, and creates and restores [Sessions](session.md). Without `storage` it keeps everything in memory.

Creating or registering an Agent never creates a Controller. A Controller binds its Agent for life: an Agent can belong to one Controller only, even after that Controller is disposed. Once bound, direct `agent.generate()` and `agent.stream()` calls run with the Controller's plugins and storage, each in a new Thread, and throw `ControllerNotReady` until `initialize()` resolves. Delegation and subagents are plugin behavior: a plugin that registers another Agent with [`agent.register()`](plugin.md#agentregister) decides how it runs. The [Controller guide](../docs/controller.md) explains when you need one.

## Usage example

```ts
import { Agent, Controller } from "@beavory/core";
import { OpenAIChat } from "@beavory/openai";

const agent = new Agent({
  id: "assistant",
  model: new OpenAIChat({
    apiKey: process.env.OPENAI_API_KEY!,
    model: process.env.OPENAI_MODEL!,
  }),
});
const controller = new Controller({ id: "my-app", agent });

try {
  await controller.initialize();
  const session = await controller.createSession({
    threadId: "conversation-42",
    scope: { userId: "demo-user" },
  });
  await session.followUp("Hello");
} finally {
  await controller.dispose();
}
```

## Constructor

```ts
new Controller(options: { id: string; agent: Agent; storage?: AgentStorage; plugins?: readonly Plugin[]; records?: readonly RecordDefinition[] })
```

| Name | Type | Default | Description |
| --- | --- | --- | --- |
| `id` (required) | `string` | | Non-empty ID. Only one live Controller per ID is allowed in a process; a duplicate throws `RegistrationConflict` until the first is disposed. |
| `agent` (required) | `Agent` | | The Agent this Controller owns. Throws `AgentAlreadyBound` if another Controller owns it. The Controller and its Sessions carry this Agent's types ([Types from your Agent](agent.md#types-from-your-agent)), inferred without type arguments. |
| `storage` | [`AgentStorage`](storage.md#agentstorage) | the one of its `Beavory`, else memory | Where Sessions, Threads, checkpoints and records are kept. Fixed once `initialize()` runs. See [Choose storage](../docs/storage.md#choose-storage). |
| `plugins` | `readonly Plugin[]` | `[]` | Plugins set up by `initialize()`, in array order. See [Plugin](plugin.md). |
| `records` | `readonly RecordDefinition[]` | `[]` | Record definitions from `defineRecord`, usable by every plugin's [`storage.records`](plugin.md#storagerecords) and served over HTTP. Two definitions of one namespace with different schemas throw `RegistrationConflict`. |

## Properties

| Name | Type | Description |
| --- | --- | --- |
| `id` | `string` | The Controller ID. |
| `agent` | `Agent` | The owned Agent. |
| `plugins` | `{ list, attach, detach }` | Runtime plugin management. See below. |

## Methods

### initialize()

```ts
initialize(): Promise<void>
```

Opens the storage, sets up plugins in order and emits `ready`. Calling it again returns the same promise. Every other method except `isReady()` and `dispose()` throws `ControllerNotReady` until it resolves, and `Disposed` once `dispose()` has started. If a plugin's setup fails, the plugins already set up are disposed and the promise rejects with that error. After `dispose()`, it rejects with `Disposed`.

### isReady()

```ts
isReady(): boolean
```

`true` after `initialize()` succeeds and before `dispose()` starts.

### createSession()

```ts
createSession(options?: SessionOptions): Promise<Session<typeof agent>>
```

Creates and stores a new Session for this Controller's Agent.

| Name | Type | Default | Description |
| --- | --- | --- | --- |
| `id` | `string` | generated | Session ID. Throws `RegistrationConflict` if it exists. |
| `scope` | `Scope` | `{}` | Filters every Thread the Session reads or creates. Values must be strings, finite numbers or booleans; otherwise `InvalidConfiguration`. |
| `model` | [`ModelSelection`](model-provider.md#modelselection) | Agent default | Initially selected model. A bare `"modelId"` is read against the Agent's default model. |
| `metadata` | `JsonObject` | `{}` | Stored with the Session. Read it with `session.metadata()`. |
| `threadId` | `string` | | Creates a new Thread with this ID and selects it. Throws `RegistrationConflict` if the Thread exists, also when two creates of the ID race ([details](thread.md)). Without it, call `session.thread.create()` or `session.thread.switch()` before the first `followUp()`. |

### getSession()

```ts
getSession(id: string, query?: { scope?: Scope }): Promise<Session<typeof agent> | null>
```

Restores a stored Session, or returns `null` if it does not exist or does not match `scope`. Throws `SessionAgentMismatch` if it belongs to another Agent, `ModelContextIncompatible` if its stored model connection no longer matches the provider's, and `ThreadNotFound` if its selected Thread is gone. A restored Session never resumes unfinished work by itself; call [`session.resume()`](session.md#resume) or [`session.recover()`](session.md#recover).

### listSessions()

```ts
listSessions(query?: { scope?: Scope; limit?: number; cursor?: string }): Promise<Page<SessionRecord>>
```

Lists stored Session records for this Agent as `{ items, nextCursor }`. These are records, not live handles; restore one with `getSession()`. `limit` defaults to 50 and must be between 1 and 200 (`InvalidConfiguration`).

| `SessionRecord` field | Type |
| --- | --- |
| `id`, `agentId` | `string` |
| `scope` | `Scope` |
| `metadata` | `JsonObject` |
| `selectedThreadId` | `string \| null` |
| `selectedModel` | `{ ref: ModelRef; options?: JsonObject; connection? }` |
| `revision` | `number` |
| `createdAt`, `updatedAt` | `string` (ISO time) |

### listStreams()

```ts
listStreams(query?: { status?: StreamStatus; scope?: Scope; limit?: number; cursor?: string }): Promise<Page<ListedStream>>
```

Lists this Agent's executions on every Thread that is not deleted, newest first, as `{ items, nextCursor }`. `limit` defaults to 50 and must be between 1 and 200 (`InvalidConfiguration`). A cursor belongs to its `status` and `scope`; with others it is `InvalidCursor`.

Each item is a `StreamRecord` with `owned`: whether a live process holds the Thread. After a crash an execution stays `"running"` in storage. When it is not `owned`, continue it with [`session.recover()`](session.md#recover).

### plugins.list()

```ts
plugins.list(): readonly AttachedPlugin[]
```

The attached plugins, in the order their hooks run. Each `AttachedPlugin` has:

| Name | Type | Description |
| --- | --- | --- |
| `plugin` | `Plugin` | The instance you passed. |
| `capabilities` | `readonly { kind: string; id: string; value: unknown }[]` | What its `setup()` registered: `kind` is `"tool"`, `"interruption"`, `"state"`, `"record"` and so on, and `value` the registered object, such as the `Tool`. |
| `hooks` | `readonly { event: string; kind: EventKind }[]` | The events it hooks into, each once, with the [kind](plugin.md#hook-kinds) of the event. |

### plugins.attach()

```ts
plugins.attach(plugin: Plugin): Promise<void>
```

Sets up a plugin on a ready Controller. New executions see it; running executions keep the plugins they started with. Throws `RegistrationConflict` if a plugin with the same ID is attached or a capability it registers already exists. If `setup()` throws, its registrations are rolled back and the error is rethrown.

### plugins.detach()

```ts
plugins.detach(id: string): Promise<void>
```

Disposes a plugin by ID and removes its tools, hooks and providers for new executions. Does nothing if no plugin has that ID.

### dispose()

```ts
dispose(): Promise<void>
```

Waits for initialization, closes live Sessions (discarding queued input and emitting `session.closed`), shuts down the Agent (aborting executions still running; suspended ones stay pending in storage), emits `shutdown`, then disposes plugins. The storage stays open: it and its connection are yours. Errors from closing Sessions, shutting down the Agent or `shutdown` hooks are reported as diagnostics instead of rejecting. Calling it again returns the same promise. A disposed Controller cannot be initialized again, and its Agent cannot join another Controller.

## Related

- [Controller guide](../docs/controller.md)
- [Sessions guide](../docs/sessions/index.md)
- [Plugin](plugin.md)
- [Storage](storage.md)
- [Plugins and hooks guide](../plugins/plugins-and-hooks/index.md)
- [Agent](agent.md)
- [Session](session.md)
- [Events and hooks](events-and-hooks.md)
