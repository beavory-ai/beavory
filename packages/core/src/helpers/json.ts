import { fail } from "../errors.js";
import { freezeSnapshot, jsonSnapshots } from "./json-snapshot.js";

const INVALID_DATA = "InvalidData";
export type JsonValue =
  | null
  | boolean
  | number
  | string
  | readonly JsonValue[]
  | { readonly [key: string]: JsonValue };
export type JsonObject = { readonly [key: string]: JsonValue };
export function assertJson(
  value: unknown,
  parents = new Set<object>(),
): asserts value is JsonValue {
  if (value === null || typeof value === "string" || typeof value === "boolean")
    return;
  if (typeof value === "number" && Number.isFinite(value)) return;
  if (typeof value !== "object" || parents.has(value!))
    fail(INVALID_DATA, "Value is not serializable JSON");
  const object = value as object;
  if (jsonSnapshots.has(object)) return;
  if (
    !Array.isArray(object) &&
    Object.getPrototypeOf(object) !== Object.prototype &&
    Object.getPrototypeOf(object) !== null
  )
    fail(INVALID_DATA, "JSON objects must be plain data");
  if (Object.getOwnPropertySymbols(object).length)
    fail(INVALID_DATA, "Symbol keys are not JSON");
  parents.add(object);
  if (Array.isArray(object)) {
    for (let i = 0; i < object.length; i++) assertJson(object[i], parents);
  } else {
    for (const descriptor of Object.values(
      Object.getOwnPropertyDescriptors(object),
    )) {
      if (!("value" in descriptor))
        fail(INVALID_DATA, "Accessors are not JSON data");
      assertJson(descriptor.value, parents);
    }
  }
  parents.delete(object);
}
const NUL = "\u0000";
/**
 * Whether a string, or any key or string inside a value, holds U+0000 or a lone UTF-16 surrogate. Backends cannot all
 * store these (PostgreSQL rejects both; UTF-8 drivers replace lone surrogates), so core rejects them before any backend.
 */
export function hasUnstorableText(value: unknown): boolean {
  if (typeof value === "string") return value.includes(NUL) || !value.isWellFormed();
  return value !== null && typeof value === "object" &&
    Object.entries(value).some(([key, item]) => hasUnstorableText(key) || hasUnstorableText(item));
}
/** Asserts JSON that every backend stores unchanged: no U+0000 and no lone surrogates, rejected with `InvalidData`. */
export function assertStorableJson(value: unknown): asserts value is JsonValue {
  assertJson(value);
  if (hasUnstorableText(value)) fail(INVALID_DATA, "Stored data must not contain U+0000 or lone surrogates");
}
export function deepFreeze<T>(value: T): Readonly<T> {
  return freezeSnapshot(value, false);
}
// Ancestors are only searched past this depth: a cycle must revisit an ancestor, so it is still found.
const CYCLE_CHECK_DEPTH = 32;
const PROTO_KEY = "__proto__";

/** Validates, copies, freezes and proves one JSON graph in a single walk. Each source value is read once. */
export function immutable<T>(value: T): Readonly<T> {
  return snapshotOf(value, 0, []) as Readonly<T>;
}

// An array that is not plain indexed data (extra keys, holes, accessors, hidden elements) keeps the three-step path.
function snapshotSlow(value: object): unknown {
  assertJson(value);
  const copy = structuredClone(value);
  assertJson(copy); // the source may have changed while it was read
  return freezeSnapshot(copy, true);
}

function snapshotOf(value: unknown, depth: number, ancestors: object[]): unknown {
  if (value === null || typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value !== "object") fail(INVALID_DATA, "Value is not serializable JSON");
  if (jsonSnapshots.has(value)) return value;
  if (depth >= CYCLE_CHECK_DEPTH && ancestors.includes(value))
    fail(INVALID_DATA, "Value is not serializable JSON");
  if (Array.isArray(value)) {
    const length = value.length;
    if (Reflect.ownKeys(value).length !== length + 1) return snapshotSlow(value);
    const copy = new Array<unknown>(length);
    let proven = true;
    ancestors.push(value);
    for (let index = 0; index < length; index++) {
      const descriptor = Object.getOwnPropertyDescriptor(value, index);
      if (!descriptor || !("value" in descriptor) || !descriptor.enumerable) {
        ancestors.pop();
        return snapshotSlow(value);
      }
      const item = snapshotOf(descriptor.value, depth + 1, ancestors);
      copy[index] = item;
      if (proven && item !== null && typeof item === "object") proven = jsonSnapshots.has(item);
    }
    ancestors.pop();
    Object.freeze(copy);
    if (proven) jsonSnapshots.add(copy);
    return copy;
  }
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null)
    fail(INVALID_DATA, "JSON objects must be plain data");
  const copy: Record<string, unknown> = {};
  let proven = true;
  ancestors.push(value);
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key === "symbol") fail(INVALID_DATA, "Symbol keys are not JSON");
    const descriptor = Object.getOwnPropertyDescriptor(value, key)!;
    if (!("value" in descriptor)) fail(INVALID_DATA, "Accessors are not JSON data");
    const item = snapshotOf(descriptor.value, depth + 1, ancestors);
    if (!descriptor.enumerable) continue; // validated, but left out of the copy like structuredClone
    if (proven && item !== null && typeof item === "object") proven = jsonSnapshots.has(item);
    if (key === PROTO_KEY) Object.defineProperty(copy, key, { value: item, enumerable: true, writable: true, configurable: true });
    else copy[key] = item;
  }
  ancestors.pop();
  Object.freeze(copy);
  if (proven) jsonSnapshots.add(copy); // a slow-path child may be frozen yet unproven (non-JSON extra array properties)
  return copy;
}
export interface Clock {
  now(): string;
}
export interface IdGenerator {
  next(kind: string): string;
}
export const systemClock: Clock = { now: () => new Date().toISOString() };
export const randomIds: IdGenerator = {
  next: () => globalThis.crypto.randomUUID(),
};
