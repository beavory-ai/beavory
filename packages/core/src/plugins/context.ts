import type { z } from "zod";
import type {
  AnyEvent,
  EventKind,
  EventEnvelope,
  PayloadOf,
  ResultOf,
  ContextOf,
  HookOptions,
} from "../events/definition.js";
import type { InterruptionDefinition } from "../engine/interrupt.js";
import type { EffectDefinition } from "../engine/tracked-effects.js";
import type { Tool } from "../tools/tool.js";
import type { ModelProviderRegistration } from "../models/contract.js";
import type { RecordDefinition, Records } from "../state/records.js";
import type { PluginStateDefinition } from "../state/plugin-state.js";
import type { PluginStateContext } from "../state/plugin-state.js";
import type { JsonObject } from "../helpers/json.js";
import type { Session } from "../session.js";
import type { Thread } from "../thread.js";
import type { Agent } from "../agent.js";
export type Disposer = () => void | Promise<void>;
/**
 * Plugin packages declare the capability kinds they register here, so `registry.get` and `list` return the
 * declared type: `declare module "@beavory/core" { interface CapabilityMap { search: SearchIndex } }`.
 */
export interface CapabilityMap {
  tool: Tool;
  state: PluginStateDefinition<any>;
  agent: Agent;
  record: RecordDefinition<any>;
}
/** The capability type of a kind: its `CapabilityMap` entry, or `unknown` when no package declares one. */
export type CapabilityOf<K extends string> = K extends keyof CapabilityMap ? CapabilityMap[K] : unknown;
/** Read access to capabilities captured for the current hook execution. */
export interface CapabilityRegistry {
  get<K extends string>(kind: K, id: string): CapabilityOf<K> | undefined;
  list<K extends string>(kind: K): readonly CapabilityOf<K>[];
}
/** Controls that do not wait for completion of the active execution. */
export type SessionHookHandle = Pick<
  Session,
  | "id"
  | "scope"
  | "model"
  | "thread"
  | "followUp"
  | "state"
  | "isIdle"
  | "isDisposed"
>;
export type ThreadHookHandle = Pick<
  Thread,
  | "id"
  | "scope"
  | "snapshot"
  | "getHistory"
  | "getCheckpoint"
  | "listCheckpoints"
  | "listInterrupts"
>;
export interface HookContext {
  readonly registry: CapabilityRegistry;
  readonly sessionId?: string;
  readonly signal?: AbortSignal;
  readonly session?: SessionHookHandle;
  readonly thread?: ThreadHookHandle;
  /** The execution's parsed context on execution hooks, `null` when it has none; plugins parse it with their own schema. */
  readonly context?: JsonObject | null;
  readonly [key: string]: unknown;
}
export interface SessionHookContext extends HookContext {
  readonly session: SessionHookHandle;
}
export interface ThreadHookContext extends HookContext {
  readonly thread: ThreadHookHandle;
}
/** Durable execution state available at lifecycle observations, without control services. */
export interface StateHookContext extends HookContext {
  readonly state: PluginStateContext;
}
export type EventHandler<D extends AnyEvent> = (
  event: EventEnvelope<PayloadOf<D>, D>,
  context: ContextOf<D>,
) => ResultOf<D> | void | Promise<ResultOf<D> | void>;
export interface PluginContext {
  /** Registers an Agent owned by this plugin; shutdown follows plugin disposal. */
  readonly agent: { register(agent: Agent): void };
  readonly effects: { register(definition: EffectDefinition): void };
  readonly interruptions: {
    register(definition: InterruptionDefinition): void;
  };
  readonly state: {
    define<S extends z.ZodType>(
      definition: Omit<PluginStateDefinition<S>, "pluginId">,
    ): PluginStateDefinition<S>;
  };
  readonly storage: {
    /** Typed independent records in the Controller's storage: `define` during setup, read and write after initialization. */
    readonly records: Records;
  };
  readonly tools: { register(tool: Tool): void };
  readonly models: {
    register(provider: ModelProviderRegistration): void;
  };
  hook<D extends AnyEvent>(
    name: D,
    handler: EventHandler<D>,
    options?: HookOptions,
  ): Disposer;
  emit<D extends AnyEvent>(
    definition: D,
    payload: PayloadOf<D>,
  ): Promise<ResultOf<D>>;
  defer(disposer: Disposer): void;
  readonly registry: {
    register<K extends string>(kind: K, id: string, value: CapabilityOf<K>, version?: number): void;
  };
}
/** A plugin on a Controller, with what its `setup()` registered. */
export interface AttachedPlugin {
  readonly plugin: Plugin;
  /** Its tools, interruptions, state and so on, each with its kind. */
  readonly capabilities: readonly { readonly kind: string; readonly id: string; readonly value: unknown }[];
  /** The events it hooks into, each once. A `"notification"` only watches; the others can change or stop a run. */
  readonly hooks: readonly { readonly event: string; readonly kind: EventKind }[];
}
/** Instance contract implemented by built-in and user-defined plugin classes. */
export interface Plugin {
  readonly id: string;
  readonly version?: number;
  readonly configurationId?: string;
  setup(beavory: PluginContext): void | Disposer | Promise<void | Disposer>;
}
