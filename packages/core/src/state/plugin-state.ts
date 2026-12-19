import type { z } from "zod";
import { fail, requireId } from "../errors.js";
import { assertStorableJson, immutable, type JsonValue } from "../helpers/json.js";
import { DATA_TARGET, parseData, requireSchema } from "../helpers/schema-data.js";
import type { PluginStateSnapshot } from "./schema.js";
import type { StorageBackend } from "./storage-ports.js";

const UNSUPPORTED_BOUNDARY = "UnsupportedBoundary";
const SCHEMA_NOT_REPARSABLE =
  "The state schema's output must parse again as its input";
/** Plugin state typed by its schema: writers pass `z.input`, readers get `z.output`, and the output is what is stored. */
export interface PluginStateDefinition<S extends z.ZodType = z.ZodType> {
  pluginId: string;
  namespace: string;
  version: number;
  schema: S;
  initial: z.input<S>;
  migrate?: (value: unknown, fromVersion: number) => z.input<S>;
  fork?:
  | "copy"
  | "reset"
  | ((
    value: z.output<S>,
    context: { sourceThreadId: string; targetThreadId: string },
  ) => z.input<S>);
}
/** @internal Parses a value with the state's schema; a mismatch fails InvalidData naming the namespace. */
export function parseState<S extends z.ZodType>(
  definition: PluginStateDefinition<S>,
  value: unknown,
): z.output<S> {
  return immutable(
    parseData(definition.schema, value, DATA_TARGET.STATE, {
      namespace: definition.namespace,
    }),
  ) as z.output<S>;
}
export function definePluginState<S extends z.ZodType>(
  definition: PluginStateDefinition<S>,
): PluginStateDefinition<S> {
  requireId(definition.pluginId);
  requireId(definition.namespace);
  if (
    !Number.isInteger(definition.version) ||
    definition.version < 1
  )
    fail("InvalidConfiguration", "Invalid state version");
  // A definition needs a schema, so a missing one is checked like any other non-schema value.
  requireSchema(definition.schema ?? null, "state schema");
  // Stored values are parsed again on every read, so the schema must accept its own output.
  if (!definition.schema.safeParse(parseState(definition, definition.initial)).success)
    fail("InvalidConfiguration", SCHEMA_NOT_REPARSABLE);
  return Object.freeze({
    ...definition,
    initial: immutable(definition.initial) as z.input<S>,
  });
}
export class PluginStateAccess {
  private shared: { entries: PluginStateSnapshot[] };
  private get entries() {
    return this.shared.entries;
  }
  constructor(
    private readonly definitions: readonly PluginStateDefinition<any>[],
    private readonly owner: {
      type: PluginStateSnapshot["ownerType"];
      id: string;
    },
    entries: readonly PluginStateSnapshot[] = [],
    private readonly publish?: () => Promise<string>,
    shared?: { entries: PluginStateSnapshot[] },
    private readonly ownedPort?: StorageBackend["ownedState"],
    /** When set, only this plugin's definitions are usable. */
    private readonly pluginId?: string,
  ) {
    this.shared = shared ?? { entries: entries.slice() };
  }
  withOwner(owner: {
    type: PluginStateSnapshot["ownerType"];
    id: string;
  }): PluginStateAccess {
    if (owner.type === "agent" || owner.type === "session")
      fail(
        UNSUPPORTED_BOUNDARY,
        "Use explicit owned-state CAS for non-thread owners",
      );
    return new PluginStateAccess(
      this.definitions,
      owner,
      [],
      this.publish,
      this.shared,
      this.ownedPort,
      this.pluginId,
    );
  }
  /** @internal The view a plugin's hooks get: only definitions that plugin registered. */
  forPlugin(pluginId: string): PluginStateAccess {
    return new PluginStateAccess(
      this.definitions,
      this.owner,
      [],
      this.publish,
      this.shared,
      this.ownedPort,
      pluginId,
    );
  }
  owned(owner: { type: "agent" | "session"; id: string }) {
    requireId(owner.id);
    const port = this.ownedPort;
    if (!port) fail(UNSUPPORTED_BOUNDARY, "Owned state port unavailable");
    const key = (definition: PluginStateDefinition<any>) => {
      this.requireRegistered(definition);
      return {
        ownerType: owner.type,
        ownerId: owner.id,
        pluginId: definition.pluginId,
        namespace: definition.namespace,
      };
    };
    return {
      read: async <S extends z.ZodType>(
        definition: PluginStateDefinition<S>,
      ) => {
        const value = await port.get(key(definition));
        let data: unknown = value ? value.data : definition.initial;
        if (value && value.version !== definition.version) {
          if (
            value.version > definition.version ||
            !definition.migrate
          )
            fail("PluginStateIncompatible", "Missing state migration");
          data = definition.migrate(data, value.version);
        }
        return {
          value: parseState(definition, data),
          revision: value?.revision ?? 0,
          version: definition.version,
        };
      },
      update: async <S extends z.ZodType>(
        definition: PluginStateDefinition<S>,
        expectedRevision: number,
        value: z.input<S>,
      ) => {
        const id = key(definition),
          data = parseState(definition, value);
        const state = immutable({
          ...id,
          version: definition.version,
          revision: expectedRevision + 1,
          data: data as JsonValue,
        });
        assertStorableJson(state);
        await port.compareAndSet(state, expectedRevision);
        return { value: data, revision: state.revision };
      },
    };
  }
  private requireRegistered(definition: PluginStateDefinition<any>): void {
    if (
      (this.pluginId !== undefined && definition.pluginId !== this.pluginId) ||
      !this.definitions.some(
        (d) =>
          d.pluginId === definition.pluginId &&
          d.namespace === definition.namespace &&
          d.version === definition.version,
      )
    )
      fail("RegistrationConflict", "Plugin state not registered");
  }
  private resolve(definition: PluginStateDefinition<any>): PluginStateSnapshot {
    this.requireRegistered(definition);
    let entry = this.entries.find(
      (s) =>
        s.pluginId === definition.pluginId &&
        s.namespace === definition.namespace &&
        s.ownerType === this.owner.type &&
        s.ownerId === this.owner.id,
    );
    if (!entry) {
      entry = {
        pluginId: definition.pluginId,
        namespace: definition.namespace,
        ownerType: this.owner.type,
        ownerId: this.owner.id,
        version: definition.version,
        revision: 0,
        data: parseState(definition, definition.initial),
      };
      this.entries.push(entry);
    }
    if (entry.version !== definition.version) {
      if (entry.version > definition.version || !definition.migrate)
        fail("PluginStateIncompatible", "Missing state migration");
      const migrated = immutable({
        ...entry,
        version: definition.version,
        revision: entry.revision + 1,
        data: parseState(
          definition,
          definition.migrate(entry.data, entry.version),
        ),
      });
      this.entries[this.entries.indexOf(entry)] = migrated;
      entry = migrated;
    }
    return entry;
  }
  /** Parses the stored value too: an entry written by another shape of the same version fails InvalidData. */
  get<S extends z.ZodType>(definition: PluginStateDefinition<S>): z.output<S> {
    return parseState(definition, this.resolve(definition).data);
  }
  update<S extends z.ZodType>(
    definition: PluginStateDefinition<S>,
    value: z.input<S> | ((previous: z.output<S>) => z.input<S>),
  ): void {
    const entry = this.resolve(definition),
      data = parseState(
        definition,
        // State values are JSON, so a function is always the updater form.
        typeof value === "function"
          ? (value as (previous: z.output<S>) => z.input<S>)(this.get(definition))
          : value,
      ) as JsonValue;
    this.entries[this.entries.indexOf(entry)] = immutable({
      ...entry,
      revision: entry.revision + 1,
      data,
    });
  }
  /** @internal Drop entries whose owner ended, for every accessor sharing them. */
  discard(ended: (entry: PluginStateSnapshot) => boolean): void {
    this.shared.entries = this.entries.filter((entry) => !ended(entry));
  }
  snapshots(): readonly PluginStateSnapshot[] {
    return immutable(this.entries);
  }
  async commit(): Promise<string> {
    if (!this.publish)
      fail(
        UNSUPPORTED_BOUNDARY,
        "State commits require an execution boundary",
      );
    return this.publish();
  }
}

/** Plugin-facing state operations; checkpoint serialization stays internal. */
export type PluginStateContext = Pick<
  PluginStateAccess,
  "get" | "update" | "commit" | "owned"
> & {
  withOwner(
    owner: Parameters<PluginStateAccess["withOwner"]>[0],
  ): PluginStateContext;
};
