import { z } from "zod";
import { assertJson, DATA_TARGET, fail, parseData, requireSchema } from "@beavory/core";
import { GRAPH_ERROR_CODE, graphError, INVALID_CONFIGURATION } from "./errors.js";

/** One state field: its run-input schema, its update schema (parsing to what `merge` takes), its start value and its merge. */
export interface Reducer<T = any, U = any, I extends z.ZodType = z.ZodType> {
  readonly kind: "last" | "append" | "reduce";
  readonly input: I;
  readonly update: z.ZodType<unknown, U>;
  readonly initial: () => T;
  readonly merge: (current: T, update: any) => T;
}
export type StateShape = Record<string, Reducer<any, any, any>>;
/** The state nodes read: each field's schema output. */
export type StateOf<R extends StateShape> = { [K in keyof R]: R[K] extends Reducer<infer T, any, any> ? T : never };
/** What a node may write: each field's update input. */
export type UpdateOf<R extends StateShape> = { [K in keyof R]?: R[K] extends Reducer<any, infer U, any> ? U : never };
/** Run input: the input side of the composed state schema. */
export type InputOf<R extends StateShape> = z.input<z.ZodObject<{ [K in keyof R]: R[K]["input"] }, z.core.$strict>>;

/** Replaces the field. Run input is the schema's input, required unless the schema accepts `undefined`. */
export function last<S extends z.ZodType>(schema: S): Reducer<z.output<S>, z.input<S>, S> {
  requireSchema(schema, "last() schema");
  return { kind: "last", input: schema, update: schema as z.ZodType<unknown, z.input<S>>, initial: () => undefined as z.output<S>, merge: (_current, update) => update };
}
/** Appends one item or an item array. Run input is an optional item array; the field starts `[]`. */
export function append<S extends z.ZodType>(item: S): Reducer<z.output<S>[], z.input<S> | z.input<S>[], z.ZodOptional<z.ZodArray<S>>> {
  requireSchema(item, "append() item schema");
  const items = z.array(item);
  return {
    kind: "append",
    input: items.optional(),
    // An array is a list of items; anything else is one item.
    update: z.union([items, item.transform((value) => [value])]) as z.ZodType<unknown, z.input<S> | z.input<S>[]>,
    initial: () => [],
    merge: (current, update: z.output<S>[]) => [...current, ...update],
  };
}
/** Folds each update into the field with `fn`. Run input is optional; the field starts at the parsed `initial`. */
export function reduce<S extends z.ZodType>(
  schema: S,
  fn: (current: z.output<S>, update: z.output<S>) => z.output<S>,
  initial: z.input<S>,
): Reducer<z.output<S>, z.input<S>, z.ZodOptional<S>> {
  requireSchema(schema, "reduce() schema");
  const start = schema.safeParse(initial);
  if (!start.success) fail(INVALID_CONFIGURATION, "reduce() initial value does not match its schema");
  // State must stay JSON (R2), so an initial value that parses to anything else is a definition error; unset is allowed.
  try { if (start.data !== undefined) assertJson(start.data); }
  catch { fail(INVALID_CONFIGURATION, "reduce() initial value does not parse to JSON"); }
  return { kind: "reduce", input: schema.optional(), update: schema as z.ZodType<unknown, z.input<S>>, initial: () => structuredClone(start.data), merge: fn };
}

interface StateSchemas { readonly input: z.ZodObject; readonly update: z.ZodObject }
const composed = new WeakMap<StateShape, StateSchemas>();
const UPDATE_OBJECT = z.object({}).loose();
const ANY_VALUE = z.unknown();

/** The composed run-input schema and update schema of a state shape, built once per shape. */
export function stateSchemas(reducers: StateShape): StateSchemas {
  let schemas = composed.get(reducers);
  if (!schemas) {
    const fields = Object.entries(reducers);
    schemas = {
      input: z.strictObject(Object.fromEntries(fields.map(([key, reducer]) => [key, reducer.input]))),
      update: z.strictObject(Object.fromEntries(fields.map(([key, reducer]) => [key, reducer.update.optional()]))),
    };
    composed.set(reducers, schemas);
  }
  return schemas;
}

/** A field set to `undefined` is no value; anything that is not an object is left for the schema to reject. */
const definedFields = (value: unknown): unknown =>
  value && typeof value === "object" && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined))
    : value;

/** Throws InvalidData (target `update`, `details.node`) unless the value is `undefined` or a JSON object. */
export function checkUpdate(value: unknown, node: string): void {
  if (value !== undefined) parseData(UPDATE_OBJECT, definedFields(value), DATA_TARGET.UPDATE, { node });
}
/** Throws InvalidData (target `update`) for a value that is not JSON. */
export function checkJsonUpdate(value: unknown, details?: Record<string, unknown>): void {
  parseData(ANY_VALUE, value, DATA_TARGET.UPDATE, details);
}

/** Build the starting state: input is parsed with the composed schema (InvalidData, target `input`), unset fields take their reducer's initial value. */
export function initialState<R extends StateShape>(reducers: R, input: unknown): StateOf<R> {
  return startState(reducers, input).state;
}

/** The composed schema's output of the run input, which a store keeps, and the starting state built from it. */
export function startState<R extends StateShape>(reducers: R, input: unknown): { input: Record<string, unknown>; state: StateOf<R> } {
  const parsed = parseData(stateSchemas(reducers).input, definedFields(input), DATA_TARGET.INPUT) as Record<string, unknown>;
  return { input: parsed, state: stateOf(reducers, parsed) };
}

/** The starting state of input the composed schema already parsed, such as a stored run's: unset fields take their reducer's initial value. */
export function stateOf<R extends StateShape>(reducers: R, parsed: Readonly<Record<string, unknown>>): StateOf<R> {
  const state: Record<string, unknown> = {};
  for (const [key, reducer] of Object.entries(reducers))
    state[key] = parsed[key] === undefined ? reducer.initial() : structuredClone(parsed[key]);
  return state as StateOf<R>;
}

/**
 * Parses one step's updates, given in node definition order, and checks that no two write one `last` field: InvalidData
 * (target `update`, `details.node`) or GraphStateConflict. Returns the parsed updates.
 */
export function checkStep(
  reducers: StateShape,
  updates: readonly (readonly [node: string, update: object])[],
): (readonly [node: string, update: Record<string, unknown>])[] {
  const schema = stateSchemas(reducers).update;
  const parsed = updates.map(([node, update]) => {
    const written = definedFields(update) as Record<string, unknown>;
    const fields = parseData(schema, written, DATA_TARGET.UPDATE, { node }) as Record<string, unknown>;
    // A schema with a default fills in a field the node left out, which is not a write.
    return [node, Object.fromEntries(Object.entries(fields).filter(([key]) => Object.hasOwn(written, key)))] as const;
  });
  const writers = new Map<string, string>();
  for (const [node, update] of parsed)
    for (const key of Object.keys(update)) {
      const other = writers.get(key);
      if (reducers[key]!.kind === "last" && other !== undefined)
        graphError(GRAPH_ERROR_CODE.STATE_CONFLICT, `Nodes ${other} and ${node} both wrote ${key} in one step`, { field: key, nodes: [other, node] });
      writers.set(key, node);
    }
  return parsed;
}

/** Merge one step's updates, given in node definition order. Parses and checks everything before applying anything. */
export function mergeStep<R extends StateShape>(
  reducers: R,
  state: StateOf<R>,
  updates: readonly (readonly [node: string, update: object])[],
): StateOf<R> {
  const parsed = checkStep(reducers, updates);
  const next: Record<string, unknown> = { ...state };
  for (const [node, update] of parsed)
    for (const [key, value] of Object.entries(update)) {
      const reducer = reducers[key]!;
      next[key] = reducer.merge(next[key], value);
      // A reduce result comes from developer code, not a parsed update; state must stay JSON (R2).
      if (reducer.kind === "reduce") checkJsonUpdate(next[key], { node });
    }
  return next as StateOf<R>;
}
