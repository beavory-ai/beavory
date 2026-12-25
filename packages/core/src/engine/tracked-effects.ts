import { z } from "zod";
import {
  fail,
  requireId,
  BeavoryError,
  errorInfo,
  errorFromInfo,
  type ErrorInfo,
  type ErrorOrigin,
} from "../errors.js";
import {
  assertJson,
  immutable,
  type JsonValue,
  type JsonObject,
} from "../helpers/json.js";
import type { ModelChunk, ModelRequest } from "../models/contract.js";
import type { AnyEvent, PayloadOf } from "../events/definition.js";
import type { HookContext } from "../plugins/context.js";
import {
  PluginStateAccess,
  type PluginStateDefinition,
  type PluginStateContext,
} from "../state/plugin-state.js";
import { canonicalJson } from "../state/commit.js";
import { abortable } from "./abort.js";

const RECOVERY_REQUIRED = "RecoveryRequired";
const EFFECT_KEY_CONFLICT = "EffectKeyConflict";
export interface EffectContext {
  signal: AbortSignal;
  threadId: string;
  streamId: string;
  turnId: string | null;
  toolExecutionId?: string;
  operationId: string;
  key: string;
}
/** An external effect; execute and reconcile get the parsed input and return what outputSchema parses. */
export interface EffectDefinition<
  I extends z.ZodType = any,
  O extends z.ZodType = any,
> {
  id: string;
  version: number;
  inputSchema: I;
  outputSchema: O;
  execute: (input: z.output<I>, context: EffectContext) => Promise<z.input<O>>;
  reconcile?: (operation: {
    input: z.output<I>;
    key: string;
    id: string;
  }) => Promise<
    | { status: "completed"; output: z.input<O> }
    | { status: "safeToRetry" }
    | { status: "unknown" }
  >;
}
export function defineEffect<I extends z.ZodType, O extends z.ZodType>(
  definition: EffectDefinition<I, O>,
): EffectDefinition<I, O> {
  requireId(definition.id);
  if (!Number.isInteger(definition.version) || definition.version < 1)
    fail("InvalidConfiguration", "Invalid effect version");
  return Object.freeze({ ...definition });
}
/** The plugin state schema that keeps each effect's records by key. */
export const EFFECT_STATE_SCHEMA = z.record(z.string(), z.json());
export interface EffectBinding {
  definition: EffectDefinition;
  pluginId: string;
  stateDefinition: PluginStateDefinition<typeof EFFECT_STATE_SCHEMA>;
}
export interface TrackedServices {
  models: {
    stream(request: ModelRequest): AsyncIterable<ModelChunk>;
  };
  effects: {
    execute<I extends z.ZodType, O extends z.ZodType>(
      definition: EffectDefinition<I, O>,
      input: z.input<I>,
      options: { key: string },
    ): Promise<z.output<O>>;
  };
  events: {
    emit<D extends AnyEvent>(
      definition: D,
      payload: PayloadOf<D>,
    ): Promise<void>;
  };
}
export interface ExecutionHookContext extends HookContext, TrackedServices {
  /** The execution's parsed context, `null` when it has none. */
  readonly context: JsonObject | null;
  readonly state: PluginStateContext;
  readonly signal: AbortSignal;
  readonly threadId: string;
  readonly streamId: string;
}
type EffectRecord = {
  digest: string;
  status: "dispatched" | "completed" | "failed" | "unknown";
  input: JsonValue;
  output?: JsonValue;
  error?: JsonValue;
  operationId: string;
};
export class EffectService {
  constructor(
    private readonly lookup: (id: string) => EffectBinding | undefined,
    private readonly state: PluginStateAccess,
    private readonly commit: () => Promise<void>,
    private readonly context: Omit<EffectContext, "key" | "operationId">,
    private readonly nextId: () => string,
    private readonly locks: Map<string, Promise<unknown>>,
    /** Set when a tool's own call runs the effect: its errors are that tool's failures. */
    private readonly origin?: ErrorOrigin,
  ) { }
  async execute<I extends z.ZodType, O extends z.ZodType>(
    definition: EffectDefinition<I, O>,
    input: z.input<I>,
    options: { key: string },
  ): Promise<z.output<O>> {
    const key = requireId(options.key, "effect key");
    const parsed = immutable(definition.inputSchema.parse(input)) as z.output<I>;
    const lock = definition.id + ":" + key,
      digest = canonicalJson({
        id: definition.id,
        version: definition.version,
        input: parsed,
      });
    const previous = this.locks.get(lock);
    const operation = (previous ?? Promise.resolve())
      .catch(() => { /* Inspect committed outcome even after a failed predecessor. */ })
      .then(() => this.perform(definition, parsed, key, digest));
    this.locks.set(lock, operation);
    try {
      return await operation;
    } finally {
      if (this.locks.get(lock) === operation) this.locks.delete(lock);
    }
  }
  private async perform<I extends z.ZodType, O extends z.ZodType>(
    definition: EffectDefinition<I, O>,
    input: z.output<I>,
    key: string,
    digest: string,
  ): Promise<z.output<O>> {
    const binding = this.lookup(definition.id);
    if (!binding || binding.definition.version !== definition.version)
      fail("ResumeIncompatible", "Effect contract is missing");
    const origin: ErrorOrigin = this.origin ?? {
      source: "plugin",
      pluginId: binding.pluginId,
    };
    const data = this.state.get(binding.stateDefinition),
      prior = data[key] as unknown as EffectRecord | undefined;
    if (prior && prior.digest !== digest)
      fail(
        EFFECT_KEY_CONFLICT,
        "Effect key reused with another input or contract",
      );
    const save = async (record: EffectRecord) => {
      this.state.update(binding.stateDefinition, (previous) => ({
        ...previous,
        [key]: record as unknown as z.JSONType,
      }));
      await this.commit();
    };
    // The stored output was parsed when produced; parsing it again would apply a transform twice.
    if (prior?.status === "completed")
      return immutable(prior.output) as z.output<O>;
    if (prior?.status === "failed") {
      throw errorFromInfo(prior.error as unknown as ErrorInfo);
    }
    const operationId = prior?.operationId ?? this.nextId();
    if (prior?.status === "dispatched" && prior.error && !definition.reconcile) {
      // Rethrow the invalid output as this caller's failure; the work ran, so the key stays dispatched.
      const { name, code, message, retryable, details } =
        prior.error as unknown as ErrorInfo;
      throw errorFromInfo({
        name,
        code,
        message,
        retryable,
        ...(details ? { details } : {}),
        ...origin,
      });
    }
    if (prior) {
      const outcome = definition.reconcile
        ? await definition.reconcile({ input, key, id: operationId })
        : { status: "unknown" as const };
      if (outcome.status === "unknown")
        fail(RECOVERY_REQUIRED, "Effect dispatch outcome is unknown");
      if (outcome.status === "completed") {
        const output = definition.outputSchema.parse(outcome.output);
        assertJson(output);
        await save({
          digest,
          status: "completed",
          input: input as JsonValue,
          output: output as JsonValue,
          operationId,
        });
        return immutable(output) as z.output<O>;
      }
    }
    await save({
      digest,
      status: "dispatched",
      input: input as JsonValue,
      operationId,
    });
    let executed = false;
    try {
      const result = await abortable(
        definition.execute(input, { ...this.context, key, operationId }),
        this.context.signal,
        () =>
          new BeavoryError(
            RECOVERY_REQUIRED,
            "Effect cancelled with unknown external outcome",
          ),
      );
      executed = true;
      const output = definition.outputSchema.parse(result);
      assertJson(output);
      await save({
        digest,
        status: "completed",
        input: input as JsonValue,
        output: output as JsonValue,
        operationId,
      });
      return immutable(output) as z.output<O>;
    } catch (error) {
      const info = errorInfo(error, origin),
        unknown =
          ["StorageUnavailable", "OwnershipLost", RECOVERY_REQUIRED].includes(
            info.code,
          ) || info.source === "storage";
      // The external call ran; an invalid output keeps the dispatched record so the next attempt reconciles.
      if (executed && !unknown) {
        await save({
          digest,
          status: "dispatched",
          input: input as JsonValue,
          error: info as unknown as JsonValue,
          operationId,
        });
        throw error;
      }
      await save({
        digest,
        status: unknown ? "unknown" : "failed",
        input: input as JsonValue,
        error: info as unknown as JsonValue,
        operationId,
      });
      if (unknown)
        fail(RECOVERY_REQUIRED, "Effect outcome requires reconciliation");
      throw error;
    }
  }
}
