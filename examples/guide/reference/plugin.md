---
title: Plugin
description: The Plugin contract, the setup context and everything a plugin can register, with hook contexts, plugin state, effects, interruptions, custom events and the Node PluginManager.
---

# Plugin

A plugin is an object with an `id` and a `setup(beavory)` method. Pass it to a [Controller](controller.md); `setup()` runs during `controller.initialize()` or `controller.plugins.attach()` and receives a `PluginContext`. Everything the plugin registers through that context is removed again when the plugin is detached or the Controller is disposed. The [plugins and hooks guide](../plugins/plugins-and-hooks/index.md) explains hook kinds and decisions.

## Usage example

```ts
import {
  defineEffect, defineInterruption, tool, ToolDecision,
  type Plugin, type PluginContext,
} from "@beavory/core";
import { createTool } from "@beavory/core/tool";
import { z } from "zod";

// Ask a person before the deploy tool runs.
const Approval = defineInterruption({
  id: "deploy.approval",
  version: 1,
  payloadSchema: z.object({ service: z.string() }),
  responseSchema: z.object({ approved: z.boolean() }),
  resolve: (response, payload) =>
    response.approved
      ? ToolDecision.allow()
      : ToolDecision.deny(`Deploy of ${payload.service} was declined.`),
});

// External work that must run once per key within a Thread, even across restarts.
const Deploy = defineEffect({
  id: "deploy.run",
  version: 1,
  inputSchema: z.object({ service: z.string() }),
  outputSchema: z.object({ deploymentId: z.string() }),
  execute: async ({ service }, context) => {
    const response = await fetch(`https://deploy.example.com/${service}`, {
      method: "POST",
      headers: { "Idempotency-Key": context.key },
      signal: context.signal,
    });
    const body = (await response.json()) as { id: string };
    return { deploymentId: body.id };
  },
});

export class DeployPlugin implements Plugin {
  readonly id = "deploy";
  readonly version = 1;

  setup(beavory: PluginContext): void {
    const deploys = beavory.state.define({
      namespace: "deploys",
      version: 1,
      schema: z.object({ count: z.number().int() }),
      initial: { count: 0 },
    });
    beavory.interruptions.register(Approval);
    beavory.effects.register(Deploy);

    beavory.tools.register(createTool({
      name: "deploy",
      description: "Deploy one service.",
      inputSchema: z.object({ service: z.string() }),
      execute: async ({ service }, context) =>
        context.effects.execute(Deploy, { service }, { key: context.toolExecutionId }),
    }));

    beavory.hook(tool.before, (event, context) => {
      if (event.payload.tool.name !== "deploy") return;
      const { count } = context.state.get(deploys);
      context.state.update(deploys, { count: count + 1 });
      return context.suspend(Approval, { service: String(event.payload.arguments.service) });
    });
  }
}
```

## Plugin

```ts
interface Plugin {
  readonly id: string;
  readonly version?: number;
  readonly configurationId?: string;
  setup(beavory: PluginContext): void | Disposer | Promise<void | Disposer>;
}
type Disposer = () => void | Promise<void>;
```

| Name | Type | Default | Description |
| --- | --- | --- | --- |
| `id` (required) | `string` | | Non-empty ID, unique per Controller. A duplicate throws `RegistrationConflict`. |
| `version` | `number` | `1` | Saved with each execution. Resuming or recovering work saved under another version fails with `ResumeIncompatible`, so change it when old work must not continue on new code. |
| `configurationId` | `string` | | Saved with each execution like `version`. Set it when a configuration change must not continue saved work. |
| `setup` (required) | `(beavory) => void \| Disposer \| Promise<…>` | | Registers capabilities. May return a disposer. |

- If `setup()` throws, everything it registered is rolled back, the error is reported as a diagnostic and rethrown.
- On detach or Controller dispose, disposers run in reverse order of registration. A disposer that throws is reported as a diagnostic.
- Running executions keep the capabilities they captured until they finish. New executions see the current set.
- Plugins are classes or plain objects. There is no base class and no API version field.

## PluginContext

The `beavory` argument of `setup()`.

| Member | Description |
| --- | --- |
| `tools.register(tool)` | Adds a [tool](create-tool.md) under `tool.name`. |
| `models.register(provider)` | Adds a model provider. See [model providers](model-provider.md). |
| `storage.register(backend)` | Selects the storage backend. See [Storage](storage.md). |
| `storage.records` | Typed independent records (`Records`) on the selected backend. See [records](#storagerecords). |
| `agent.register(agent)` | Registers another Agent this plugin owns. |
| `state.define(definition)` | Defines checkpointed plugin state. See [plugin state](#plugin-state). |
| `effects.register(definition)` | Registers a tracked effect. See [effects](#effects). |
| `interruptions.register(definition)` | Registers a resumable interruption. See [interruptions](#interruptions). |
| `hook(name, handler, options?)` | Registers a hook. See [hook()](#hook). |
| `emit(name, payload)` | Dispatches an event. See [emit()](#emit). |
| `defer(disposer)` | Runs `disposer` when the plugin is disposed. |
| `registry.register(kind, id, value, version?)` | Registers any other capability that hooks can read with `context.registry`. The value is typed by the kind's `CapabilityMap` entry ([Type plugin tools and interruptions](../plugins/plugins-and-hooks/suspend-and-resume.md#type-plugin-tools-and-interruptions)); a kind without an entry takes `unknown`. |

Every registration is keyed by kind and ID. Registering a key that already exists, from this plugin or another, throws `RegistrationConflict`. The Controller's own Agent and its tools count as registrations too.

### tools.register()

```ts
tools.register(tool: Tool): void
```

Adds a [tool](create-tool.md) under `tool.name`.

### models.register()

```ts
models.register(provider: ModelProviderRegistration): void
```

Adds a model provider. See [model providers](model-provider.md).

### storage.register()

```ts
storage.register(backend: StorageBackend): void
```

A Controller has one backend. Register it during `initialize()`; after that it throws `InvalidTransition`, and so does detaching the plugin that registered it. The backend is closed when the plugin is disposed.

### storage.records

```ts
storage.records: Records
```

Independent JSON records on the selected backend, outside conversation history and checkpoints. They do not rewind or fork with a Thread. Each namespace is typed by a definition from `defineRecord`, registered with `define()` here or with the Controller's [`records`](controller.md#constructor) option. Define in `setup()`; `append`, `get` and `list` need an initialized Controller and throw `ControllerNotReady` before.

```ts
const audit = defineRecord({ namespace: "audit", schema: z.object({ action: z.string() }) });
beavory.storage.records.define(audit);
// after ready:
const row = await beavory.storage.records.append(audit, { data: { action: "login" } }); // row.data: { action: string }
```

- A definition that is not registered throws `RegistrationConflict`.
- Data that does not match the schema throws `InvalidData` with `details.target: "record"` and `details.namespace`; nothing is stored.
- Reads parse every stored row again. A row that no longer matches (written by an older schema or through the backend's untyped port) fails `get` and `list` with `InvalidData`, `details.namespace` and `details.id`, and stays unchanged.
- Because rows are parsed again, the schema must accept its own output: no transforms that change the type. Otherwise `append` throws `InvalidConfiguration`.

Definitions are registered as capabilities of kind `"record"`, one per owner: the Controller's under the namespace, each plugin's under `pluginId:namespace`, so a namespace stays registered while any owner that defined it is attached. Find a definition with `records.definition(namespace)` or hooks' `registry.list("record")`, not `registry.get("record", namespace)`.

A `StoredRecord<T>` has `id`, `namespace`, `scope`, `data: T` and `createdAt`. Outside a Controller, `createRecords(backend.records)` gives the same methods over a backend; see [Storage](storage.md).

#### storage.records.define()

```ts
storage.records.define<S extends z.ZodType>(definition: RecordDefinition<S>): RecordDefinition<S>
```

Registers a namespace for this plugin. Defining a namespace that another owner registered with the same schema adds this plugin's own claim; another schema throws `RegistrationConflict`.

#### storage.records.definition()

```ts
storage.records.definition(namespace: string): RecordDefinition | undefined
```

The registered definition of a namespace.

#### storage.records.append()

```ts
storage.records.append<S extends z.ZodType>(definition: RecordDefinition<S>, options: { id?: string; scope?: Scope; data: z.input<S> }): Promise<StoredRecord<z.output<S>>>
```

Parses `data` (`z.input<S>`) with the schema and stores the output, which must be JSON. `id` defaults to a random ID; an ID already used in the namespace throws `RegistrationConflict`.

#### storage.records.get()

```ts
storage.records.get<S extends z.ZodType>(definition: RecordDefinition<S>, id: string, options?: { scope?: Scope }): Promise<StoredRecord<z.output<S>> | null>
```

One record, or `null` when it is missing or outside `scope`.

#### storage.records.list()

```ts
storage.records.list<S extends z.ZodType>(definition: RecordDefinition<S>, options?: { scope?: Scope; limit?: number; cursor?: string }): Promise<Page<StoredRecord<z.output<S>>>>
```

Records of one namespace, oldest first.

### agent.register()

```ts
agent.register(agent: Agent): void
```

Registers an Agent the plugin owns, for example a subagent. Hooks can find it with `context.registry.get("agent", id)`. Its `shutdown()` runs when the plugin is disposed. The registered Agent gets no hooks, history or tools from the parent: how it runs and what its results mean is up to the plugin.

### state.define()

```ts
state.define<S extends z.ZodType>(definition: Omit<PluginStateDefinition<S>, "pluginId">): PluginStateDefinition<S>
```

Defines checkpointed plugin state. See [plugin state](#plugin-state).

### effects.register()

```ts
effects.register(definition: EffectDefinition): void
```

Registers a tracked effect. See [effects](#effects).

### interruptions.register()

```ts
interruptions.register(definition: InterruptionDefinition): void
```

Registers a resumable interruption. See [interruptions](#interruptions).

### registry.register()

```ts
registry.register<K extends string>(kind: K, id: string, value: CapabilityOf<K>, version?: number): void
```

Registers any other capability that hooks can read with `context.registry`. The value is typed by the kind's `CapabilityMap` entry ([Type plugin tools and interruptions](../plugins/plugins-and-hooks/suspend-and-resume.md#type-plugin-tools-and-interruptions)); a kind without an entry takes `unknown`.

### defer()

```ts
defer(disposer: Disposer): void
```

Runs `disposer` when the plugin is disposed.

### hook()

```ts
hook<N extends AnyEvent>(name: N, handler: EventHandler<N>, options?: HookOptions): Disposer
type EventHandler<N> = (event: EventEnvelope<PayloadOf<N>, N>, context: ContextOf<N>) =>
  ResultOf<N> | void | Promise<ResultOf<N> | void>
```

Registers `handler` for event `name` and returns a function that removes it. Built-in event names come from the event groups, such as `tool.before`; see [events and hooks](events-and-hooks.md). Handlers run in registration order.

| `HookOptions` field | Type | Default | Description |
| --- | --- | --- | --- |
| `kind` | `"notification" \| "transformation" \| "decision" \| "barrier"` | the event's kind, or `"notification"` | Only needed for a new custom event. |
| `version` | `number` | `1` | Contract version of a custom event. |

A `kind` or `version` that differs from the event's existing contract throws `RegistrationConflict`. A version that is not a positive integer throws `InvalidConfiguration`.

### emit()

```ts
emit<N extends AnyEvent>(name: N, payload: PayloadOf<N>): Promise<ResultOf<N>>
```

Dispatches an event to every hook registered for it, outside any execution, and returns the combined result. Handlers receive a context with `registry` only. Inside an execution, emit with `context.events.emit()` instead.

## Hook kinds

Every event has one kind. The kind sets what a handler may return and how several handlers combine. Handlers run in registration order.

| Kind | Handler returns | Several handlers | A thrown error |
| --- | --- | --- | --- |
| Notification | Nothing; the return value is ignored. | Every handler runs. | Reported as a diagnostic. The run continues. |
| Transformation | A replacement payload, or nothing to keep it. | Each handler sees the previous handler's result. | Fails the operation. |
| Decision | A decision object, or nothing to abstain. | Merged as described in [Decisions](decisions.md#merge-rule). | Fails the operation. |
| Barrier | Nothing; the work is awaited. | Every handler runs, even when the execution is cancelled. | Not swallowed. |

- Payloads are immutable. A transformation returns a new object.
- A `diagnostic` handler that throws is isolated; it does not emit another diagnostic.
- `context.prepare` and `provider.request` change what is sent to the model. They never rewrite stored history.
- Instruction sections from `buildInstruction()` sort by ascending `order` (missing counts as 0), then by ID. Section IDs must be unique, content a string and `order` finite; otherwise `buildInstruction()` throws `InvalidConfiguration`. The final request is normalized after `context.prepare`, so section position does not depend on hook order. Give stable content a low `order` and content that changes often a high one.
- The final assistant message returned by `message.prepare` decides which tool calls run. The prepared message and its tool records are committed together.
- After a crash, `recover` runs the hooks since the last checkpoint again; see [Recover after a crash](../docs/sessions/errors-and-retries.md#recover-an-answer). A decision a handler returned is saved at once: only the handlers after it run again.
- Recovery applies the initial `stream.before` decision before opening the first turn. If the decision chain has not saved a cursor yet, recovery supplies the initial messages from committed history.

## Hook contexts

The second argument of a hook handler. Which one an event gets is part of its contract.

| Context | Events | Adds |
| --- | --- | --- |
| `HookContext` | Notifications, such as `text.delta` and `tool.end` | `registry`, `sessionId?`, `signal?`, `session?`, `thread?` and event identity such as `threadId` and `streamId`. |
| `SessionHookContext` | `session.*` | `session` is always set. |
| `ThreadHookContext` | `thread.*` operations | `thread` is always set. |
| `StateHookContext` | `turn.start` | `state`. |
| `ExecutionHookContext` | Transformations, such as `context.prepare` and `tool.result` | `state`, `signal`, `threadId`, `streamId`, and the `TrackedServices` `models`, `effects` and `events`. |
| `DecisionHookContext` | Execution decisions, such as `tool.before` and `turn.decision` | Everything in `ExecutionHookContext`, plus `suspend()`. |

| Member | Type | Description |
| --- | --- | --- |
| `registry.get(kind, id)` | `CapabilityOf<K> \| undefined` | `CapabilityRegistry`: a capability captured for this execution, such as `("agent", "researcher")` or `("tool", "deploy")`. |
| `registry.list(kind)` | `readonly CapabilityOf<K>[]` | All captured capabilities of one kind. `CapabilityOf<K>` is the kind's `CapabilityMap` entry (core declares `tool`, `state`, `agent` and `record`), or `unknown` without one. |
| `session` | `SessionHookHandle` | `id`, `scope`, `model`, `thread`, `followUp`, `state`, `isIdle` and `isDisposed` of the Session. Present when the work started through a Session. |
| `thread` | `ThreadHookHandle` | `id`, `scope`, `snapshot`, `getHistory`, `getCheckpoint`, `listCheckpoints` and `listInterrupts` of the Thread. |
| `state` | `PluginStateContext` | Plugin state. See [plugin state](#plugin-state). |
| `models.stream(request)` | `AsyncIterable<ModelChunk>` | Calls a model; usage is recorded as an auxiliary model attempt. The adapter's default options apply under `request.options`, which are validated like run options; a stream that ends without an assistant `response` fails with `ProviderError`. |
| `effects.execute(definition, input, { key })` | `Promise<z.output<O>>` | Runs a registered effect once per key within a Thread. See [effects](#effects). |
| `events.emit(name, payload)` | `Promise<void>` | Emits a notification event inside the execution. Other kinds throw `InvalidEvent`. |
| `suspend(definition, payload?)` | `SuspendDecision` | Builds a suspend decision for a registered interruption. Return it from the handler. Pass a payload only when the definition has a `payloadSchema`. |

The `session` and `thread` handles are typed capabilities for trusted plugins, not a sandbox. They are never written into events or checkpoints.

## Plugin state

```ts
state.define<S extends z.ZodType>(definition: {
  namespace: string;
  version: number;
  schema: S;
  initial: z.input<S>;
  migrate?: (value: unknown, fromVersion: number) => z.input<S>;
  fork?: "copy" | "reset" | ((value: z.output<S>, context: { sourceThreadId: string; targetThreadId: string }) => z.input<S>);
}): PluginStateDefinition<S>
```

Defines a versioned state namespace owned by this plugin and returns its definition. The value's type comes from `schema`: you write `z.input<S>` and read `z.output<S>`. Thread state is saved in checkpoints, so it rewinds and forks with the conversation. The [state guide](../plugins/plugins-and-hooks/state.md#save-it-with-the-conversation) shows a full plugin.

| Name | Type | Default | Description |
| --- | --- | --- | --- |
| `namespace` (required) | `string` | | Unique within the plugin. |
| `version` (required) | `number` | | Positive integer. Otherwise `InvalidConfiguration`. |
| `schema` (required) | `z.ZodType` | | Parses every value written and read. Its output is what is stored, and it must be JSON. Because stored values are parsed again, the schema must accept its own output: no transforms that change the type. Otherwise `InvalidConfiguration` at define. |
| `initial` (required) | `z.input<S>` | | Value used before the first update. Parsed when the state is defined; a mismatch throws `InvalidData`. |
| `migrate` | `(value, fromVersion) => z.input<S>` | | Upgrades data saved with an older `version`; the result is parsed with `schema`. Without it, older data throws `PluginStateIncompatible`; so does newer data. |
| `fork` | `"copy" \| "reset" \| function` | `"copy"` | What a forked Thread gets. A function's result is parsed with `schema`. |

`definePluginState({ pluginId, ...definition })` builds the same definition outside `setup()`. Register it from the plugin whose ID it names: hooks can only use definitions that their plugin registered.

### PluginStateContext

`context.state` in execution, decision and `turn.start` hooks.

Every value written is parsed with the definition's `schema` and the parsed value is stored; every stored value is parsed again when read. A mismatch throws `InvalidData` with `details: { target: "state", namespace, issues }`, where `issues` lists paths and expectations, never values. A write that fails leaves the stored value unchanged. A stored value in a shape the schema no longer accepts, because the schema changed without a new `version`, fails the read the same way.

Using a definition the plugin did not register throws `RegistrationConflict`.

#### get()

```ts
get<S extends z.ZodType>(definition: PluginStateDefinition<S>): z.output<S>
```

Current value for the current owner (the Thread by default).

#### update()

```ts
update<S extends z.ZodType>(definition: PluginStateDefinition<S>, value: z.input<S> | ((previous: z.output<S>) => z.input<S>)): void
```

Sets a new value (`z.input<S>`), or `(previous) => next`. Saved with the next checkpoint.

#### commit()

```ts
commit(): Promise<string>
```

Writes a checkpoint now and returns its ID. Throws `UnsupportedBoundary` where the execution cannot commit.

#### withOwner()

```ts
withOwner(owner: { type: "thread" | "stream" | "turn"; id: string }): PluginStateContext
```

State owned by one `"thread"`, `"stream"` or `"turn"`. Stream and turn state is dropped when its Stream ends.

#### owned()

```ts
owned(owner: { type: "agent" | "session"; id: string }): { read, update }
```

State owned by an `"agent"` or `"session"`, outside checkpoints.

It uses explicit compare-and-set. `read(definition)` returns `{ value, revision, version }`; `update(definition, expectedRevision, value)` returns `{ value, revision }` and fails with `CommitConflict` if the revision changed. It is not atomic with a Thread checkpoint, and a fork does not rewind it.

## Effects

```ts
defineEffect<I extends z.ZodType, O extends z.ZodType>(definition: EffectDefinition<I, O>): EffectDefinition<I, O>
```

An effect is external work, such as a payment or a deploy, that must happen at most once per key within a Thread, across its streams and even if the process stops halfway. Define it once, register it with `beavory.effects.register()`, then run it with `context.effects.execute()` from a tool or an execution hook.

| `EffectDefinition` field | Type | Description |
| --- | --- | --- |
| `id` (required) | `string` | Effect ID, unique per Controller. |
| `version` (required) | `number` | Positive integer. Otherwise `InvalidConfiguration`. |
| `inputSchema` (required) | `z.ZodType` | Parses the input before `execute`. |
| `outputSchema` (required) | `z.ZodType` | Parses what `execute` or `reconcile` returns. The parsed output must be JSON. |
| `execute` (required) | `(input, context: EffectContext) => Promise<z.input<O>>` | Does the work. |
| `reconcile` | `({ input, key, id }) => Promise<{ status: "completed", output } \| { status: "safeToRetry" } \| { status: "unknown" }>` | Finds out what happened to a dispatch whose outcome was not saved. |

`EffectContext` has `signal`, `threadId`, `streamId`, `turnId`, `toolExecutionId?`, `operationId` and `key`. Send `key` or `operationId` to the external system as an idempotency key.

```ts
context.effects.execute(definition, input, { key }): Promise<z.output<O>>
```

1. Beavory saves that the effect was dispatched, then calls `execute`.
2. It saves the parsed output and returns it. Calling again with the same key returns the saved output without running `execute`, and without parsing it again.
3. If `execute` throws, the error is saved and thrown again for that key. Run from a tool's `execute`, that error is the tool's failure: if the tool does not catch it, the model gets `Tool failed: <message>` and the run continues. Run from a hook, it is the plugin's error and fails the execution.
4. If `execute` returns but `outputSchema` rejects the output, or the parsed output is not JSON, the error is thrown and nothing is saved as failed: the work already happened, so the key stays dispatched. The next call runs `reconcile` as in step 5; without a `reconcile`, it throws the same validation error again, as the caller's failure like step 3, and does not run `execute`.
5. If the outcome is unknown (the process stopped, the execution was cancelled, or storage failed), the next call runs `reconcile`. `completed` saves its output, `safeToRetry` runs `execute` again, and `unknown` or a missing `reconcile` throws `RecoveryRequired`.

The same key with different input throws `EffectKeyConflict`; like step 3, run from a tool it is that tool's failure. An effect that is not registered, or registered with another version, throws `ResumeIncompatible`.

Effect records are saved in the Thread's checkpoints, so a later `followUp` or stream on the same Thread that runs the same key with the same input gets the saved output. A fork starts with the records saved at its fork point. Beavory does not deduplicate across Threads: for that, send `key` or `operationId` to the external service as its own idempotency key.

## Interruptions

```ts
defineInterruption<R extends z.ZodType, D extends ResolvedDecision, P extends z.ZodType<JsonValue> | undefined>(
  definition: { id: string; version: number; responseSchema: R; payloadSchema?: P; resolve: (response: z.output<R>, payload) => D },
): InterruptionDefinition<R, D, P>
```

An interruption lets a decision hook pause an execution until someone answers. Define it once, register it with `beavory.interruptions.register()`, then return `context.suspend(definition, payload)` from a decision hook.

| Name | Type | Description |
| --- | --- | --- |
| `id` (required) | `string` | Interruption ID, unique per Controller. |
| `version` (required) | `number` | Positive integer. Otherwise `InvalidConfiguration`. |
| `responseSchema` (required) | `z.ZodType` | Parses the answer. Its input side is saved on the interrupt as JSON Schema, so it must be representable; otherwise `defineInterruption()` throws `InvalidConfiguration`. |
| `payloadSchema` | `z.ZodType<JsonValue>` | Parses the payload passed to `suspend()` (`InvalidData`, `details.target` `"payload"`, on a mismatch). Without it, `suspend(definition)` takes no payload, the stored payload is `null`, and passing one throws `InvalidData`. |
| `resolve` (required) | `(response, payload) => D` | Turns the parsed answer into the decision the hook would have returned, such as `ToolDecision.allow()`. Must be deterministic. |

The returned definition also has `responseJsonSchema`, the JSON Schema of the answer. Clients read it from the pending interrupt's `responseJsonSchema`.

- `suspend()` throws `ResumeIncompatible` if the interruption is not registered with the same version.
- The execution emits `stream.suspended` with the interrupt. Answer with [`session.resume()`](session.md#resume) or [`agent.generate({ resume: { interrupt, value } })`](agent.md#generate).
- An answer that fails `responseSchema`, or a `resolve` that throws or returns `suspend`, rejects with `InvalidData`. The interrupt stays pending.
- Resuming an interrupt twice throws `AlreadyResumed`. If the interruption was removed or its version changed, resuming throws `ResumeIncompatible`.
- After the answer, the decision chain continues with the next handler. The suspending handler does not run again.

Tools ask for input differently, with `context.suspend(payload)`, `payloadSchema` and `responseSchema`; see [createTool](create-tool.md#suspend-and-resume).

## Custom events

Declare a custom event by adding it to `EventMap`, then hook and emit it like a built-in one.

```ts
import type { HookSpec } from "@beavory/core";

declare module "@beavory/core" {
  interface EventMap {
    "deploy.finished": HookSpec<{ service: string; deploymentId: string }>;
  }
}

// In setup():
beavory.hook("deploy.finished", event => console.log(event.payload.deploymentId));
// In a tool or execution hook:
await context.events.emit("deploy.finished", { service: "api", deploymentId: "d-1" });
```

`HookSpec<Payload, Result = void, Context = HookContext>` sets the payload, the handler result and the context type. A custom event is a notification unless its first `hook()` passes another `kind`.

| Type | Description |
| --- | --- |
| `EventMap` | Every event name mapped to its `HookSpec`. |
| `AnyEvent` | Union of all event names. |
| `PayloadOf<N>`, `ResultOf<N>`, `ContextOf<N>` | Payload, result and context type of event `N`. |
| `EventKind` | `"notification" \| "transformation" \| "decision" \| "barrier"`. |
| `EventEnvelope<P, N>` | The event object: `type`, `payload`, `timestamp` and identity fields from `EventContext` (`controllerId`, `agentId`, `sessionId`, `scope`, `threadId`, `streamId`, `handleId`, `sequence`, `checkpointRevision`). `sequence` never goes down within one handle (`handleId`), but it is not a count or a unique ID: it can skip numbers, because hook-only events use them too, and it can repeat, because `state.changed` shares the number of the event that caused it. The first event you receive need not be 1, and a resume or recover runs on a new handle whose numbers start again. To order events, use `handleId` and `sequence` together with arrival order. Events of a Session itself, such as `session.*`, have no `handleId` and a separate counter per Session. |
| `StreamEvent` | Union of the envelopes of all events. `session.subscribe()` receives it. |

## PluginManager

`@beavory/core/plugin` loads plugins from a directory in Node.js hosts. Import it only in Node; the main `@beavory/core` entry does not depend on it.

```ts
import { resolve } from "node:path";
import { Agent, Controller } from "@beavory/core";
import { PluginManager } from "@beavory/core/plugin";

const manager = new PluginManager({ directory: resolve(".beavory"), hostUrl: import.meta.url });
let controller: Controller | undefined;
try {
  const plugins = await manager.load();
  controller = new Controller({ id: "host", agent: new Agent({ id: "host", model }), plugins });
  await controller.initialize();
} finally {
  try { await controller?.dispose(); } finally { manager.dispose(); }
}
```

| `PluginManagerOptions` field | Type | Default | Description |
| --- | --- | --- | --- |
| `directory` (required) | `string` | | Root directory. Resolved to an absolute path, available as `manager.directory`. |
| `hostUrl` | `string` | the `@beavory/core/plugin` module | Module URL from which plugin imports of `@beavory/*` resolve, so plugins share the host's SDK copy. |

The directory holds `plugins/` (local plugin files or folders with an `index` file), `plugins.json` (`{ "packages": [...] }`) and `npm/` (the managed npm environment: `npm/package.json`, its lockfile and `node_modules`). Neither the constructor nor `load()` creates this layout; `install()` creates `npm/` when needed.

- Every top-level file in `plugins/` with a `.mjs`, `.js`, `.cjs`, `.mts`, `.ts` or `.cts` extension is an entry; declaration files (`.d.ts` and the like) are ignored. A folder is an entry through its `index` file with one of those extensions; a folder with more than one throws. Keep helper modules inside a folder plugin.
- `load(sources)` with an explicit list resolves relative paths from `directory` and package names from `npm/`.
- Plugin imports of `@beavory/*` resolve to the host's SDK through scoped module hooks, including lazy imports. Other imports resolve from the importing file; a bare package that is missing there also resolves from `npm/`.
- Local TypeScript plugins run on Node's type stripping: erasable syntax only, with no enums, parameter properties, TSX or `tsconfig` path aliases. npm packages must publish JavaScript.
- Published plugins should declare `@beavory/core` as an optional peer dependency (and a dev dependency to build), so npm does not install a second SDK copy. The loader does not adapt incompatible APIs.
- npm may run package lifecycle scripts, and a failed npm run is not rolled back. Use one mutating process per directory.
- Node caches modules: restart the host after changing or updating a plugin on disk. Module side effects of a load are not rolled back.

Methods throw plain `Error`s. Loading runs plugin code, so load only trusted sources. Install, update and remove run one at a time. [Package and load plugins](../plugins/authoring.md) covers layout and packaging.

### discover()

```ts
discover(): Promise<string[]>
```

Local entry files in `plugins/`, sorted, then the package names in `plugins.json`.

### load()

```ts
load(sources?: readonly string[]): Promise<Plugin[]>
```

Imports each source (default: `discover()`) and returns its default export. It must be an object with `id` and `setup`; IDs must be unique. Does not call `setup()`.

### install()

```ts
install(source: string, options?: { name?: string }): Promise<string>
```

Runs npm install in `npm/` and adds the package name to `plugins.json`. `source` is an npm spec or a local path; give `name` for git or URL sources.

It resolves a local path (absolute, `./…` or `file:…`) from `directory`. For a git, URL or tarball source, `name` is required. A given `name` must match the source's package name, or `install()` throws. npm runs with `--save-exact`; only the installed plugin is added to `plugins.json`, and other fields of `plugins.json` and `npm/package.json` are kept.

### update()

```ts
update(name?: string): Promise<void>
```

Updates one installed plugin package, or all. It reinstalls packages saved with an exact registry version at `@latest` (saved exactly again) and runs `npm update` for other sources. A name that is not an installed plugin throws.

### remove()

```ts
remove(name: string): Promise<void>
```

Uninstalls a package through npm, then drops its entry from `plugins.json`. It never deletes files in `plugins/`.

### dispose()

```ts
dispose(): void
```

Removes the import hooks. Call it after the Controller is disposed. Later calls throw.

## Related

- [Plugins and hooks guide](../plugins/plugins-and-hooks/index.md)
- [Package and load plugins](../plugins/authoring.md)
- [Events and hooks](events-and-hooks.md)
- [Decisions](decisions.md)
- [Storage overview](../docs/storage.md)
- [Controller](controller.md)
- [Storage](storage.md)
