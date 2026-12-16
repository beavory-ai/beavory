import { assertJson } from "@tessar/core";
import { GRAPH_ERROR_CODE, graphError } from "./errors.js";

export interface Reducer<T, U = T> {
  readonly kind: "last" | "append" | "reduce";
  readonly initial: () => T;
  readonly merge: (current: T, update: U) => T;
}
export type StateShape = Record<string, Reducer<any, any>>;
export type StateOf<R extends StateShape> = { [K in keyof R]: R[K] extends Reducer<infer T, any> ? T : never };
export type UpdateOf<R extends StateShape> = { [K in keyof R]?: R[K] extends Reducer<any, infer U> ? U : never };

export function last<T>(): Reducer<T | undefined, T | undefined> {
  return { kind: "last", initial: () => undefined, merge: (_current, update) => update };
}
export function append<T>(): Reducer<T[], T | readonly T[]> {
  return {
    kind: "append",
    initial: () => [],
    merge: (current, update) => [...current, ...(Array.isArray(update) ? update : [update as T])],
  };
}
export function reduce<T>(fn: (current: T, update: T) => T, initial: T): Reducer<T> {
  return { kind: "reduce", initial: () => structuredClone(initial), merge: fn };
}

/** Build the starting state: given fields are set directly, the rest take their reducer's initial value. */
export function initialState<R extends StateShape>(reducers: R, input: Partial<StateOf<R>>): StateOf<R> {
  if (!input || typeof input !== "object" || Array.isArray(input))
    graphError(GRAPH_ERROR_CODE.INVALID_INPUT, "Graph input must be an object");
  const state: Record<string, unknown> = {};
  for (const key of Object.keys(input))
    if (!Object.hasOwn(reducers, key)) graphError(GRAPH_ERROR_CODE.INVALID_INPUT, "Unknown state field: " + key);
  for (const [key, reducer] of Object.entries(reducers)) {
    if (!Object.hasOwn(input, key)) { state[key] = reducer.initial(); continue; }
    const value = (input as Record<string, unknown>)[key];
    if (reducer.kind === "append" && value !== undefined && !Array.isArray(value))
      graphError(GRAPH_ERROR_CODE.INVALID_INPUT, "State field must be an array: " + key);
    try { if (value !== undefined) assertJson(value); }
    catch (error) { graphError(GRAPH_ERROR_CODE.INVALID_INPUT, "State field is not JSON: " + key, undefined, error); }
    state[key] = structuredClone(value);
  }
  return state as StateOf<R>;
}

/** Merge one step's updates, given in node definition order. Checks everything before applying anything. */
export function mergeStep<R extends StateShape>(
  reducers: R,
  state: StateOf<R>,
  updates: readonly (readonly [node: string, update: object])[],
): StateOf<R> {
  const writers = new Map<string, string>();
  for (const [node, update] of updates)
    for (const key of Object.keys(update)) {
      const reducer = Object.hasOwn(reducers, key) ? reducers[key] : undefined;
      if (!reducer) graphError(GRAPH_ERROR_CODE.INVALID_UPDATE, `Node ${node} wrote unknown state field: ${key}`, { node });
      const other = writers.get(key);
      if (reducer.kind === "last" && other !== undefined)
        graphError(GRAPH_ERROR_CODE.STATE_CONFLICT, `Nodes ${other} and ${node} both wrote ${key} in one step`, { field: key, nodes: [other, node] });
      writers.set(key, node);
    }
  const next: Record<string, unknown> = { ...state };
  for (const [, update] of updates)
    for (const [key, value] of Object.entries(update)) next[key] = reducers[key]!.merge(next[key], value);
  return next as StateOf<R>;
}
