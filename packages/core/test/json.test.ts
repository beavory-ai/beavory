import { expect, it, vi } from "vitest";
import { jsonSnapshots } from "../src/helpers/json-snapshot.js";
import { assertJson, deepFreeze, immutable } from "../src/helpers/json.js";

it("does not traverse Tessar's validated immutable snapshots again", () => {
  const snapshot = immutable({ history: [{ text: "previous", metadata: { project: "one" } }] });
  const descriptors = vi.spyOn(Object, "getOwnPropertyDescriptors");
  let traversals: number;
  try { assertJson(snapshot); traversals = descriptors.mock.calls.length; }
  finally { descriptors.mockRestore(); }
  expect(traversals).toBe(0);
});

it("revalidates caller-owned objects even when their outer object is frozen", () => {
  const nested = { value: 1 };
  const input = Object.freeze({ nested });
  assertJson(input);
  const snapshot = immutable(input);
  nested.value = NaN;
  expect(() => assertJson(input)).toThrow();
  expect(() => immutable(input)).toThrow();
  expect(snapshot.nested.value).toBe(1);
});

it("does not treat deepFreeze as JSON validation", () => {
  const invalid = deepFreeze({ value: NaN });
  expect(() => assertJson(invalid)).toThrow();
  expect(() => immutable(invalid)).toThrow();
});

it("does not trust non-JSON descendants in extra array properties", () => {
  const input = Object.assign([], { extra: new Date(0) });
  const snapshot = immutable(input);
  expect(() => assertJson(snapshot.extra)).toThrow();
});

it("does not trust a non-JSON value returned by an array accessor during cloning", () => {
  let reads = 0;
  const input = Object.defineProperty([], "0", {
    enumerable: true, get: () => ++reads === 1 ? 0 : new Date(0),
  });
  expect(() => immutable(input)).toThrow(expect.objectContaining({ code: "InvalidData" }));
});

it("does not trust array indices that structuredClone turns into holes", () => {
  const input = Object.defineProperty([], "0", { value: 1, enumerable: false });
  expect(() => immutable(input)).toThrow(expect.objectContaining({ code: "InvalidData" }));
});

it("validates the detached graph when source inspection changes earlier properties", () => {
  const input: { value: unknown } = { value: 0 };
  Object.defineProperty(input, "ignored", {
    enumerable: false,
    value: new Proxy({}, { ownKeys() { input.value = new Date(0); return []; } }),
  });
  const snapshot = immutable(input);
  expect(snapshot.value).toBe(0);
  expect(() => assertJson(snapshot)).not.toThrow();
});

it("keeps valid extra array properties detached, frozen and validated", () => {
  const input = Object.assign([1], { extra: { text: "original" } });
  const snapshot = immutable(input);
  input.extra.text = "changed";
  expect(snapshot.extra.text).toBe("original");
  expect(Object.isFrozen(snapshot.extra)).toBe(true);
  expect(() => assertJson(snapshot.extra)).not.toThrow();
});

it("keeps immutable copies detached and deeply frozen, and returns a snapshot as is", () => {
  const shared = { value: 1 };
  const source = { a: shared, b: shared };
  const snapshot = immutable(source);
  expect(immutable(snapshot)).toBe(snapshot);
  expect(snapshot.a).toEqual(snapshot.b);
  expect(snapshot.a).not.toBe(shared);
  shared.value = 2;
  expect(snapshot.a.value).toBe(1);
  expect(Object.isFrozen(snapshot.a)).toBe(true);
  expect(() => { (snapshot.a as { value: number }).value = 3; }).toThrow();
});

it("keeps an own __proto__ key as data", () => {
  const result = immutable(JSON.parse('{"__proto__":{"x":1}}') as Record<string, unknown>);
  expect(Object.getPrototypeOf(result)).toBe(Object.prototype);
  expect(Object.hasOwn(result, "__proto__")).toBe(true);
  expect((result as { x?: number }).x).toBeUndefined();
});

it("copies null-prototype objects as plain objects and leaves non-enumerable data out", () => {
  const input = Object.assign(Object.create(null) as Record<string, unknown>, { a: 1 });
  Object.defineProperty(input, "hidden", { value: 2, enumerable: false });
  const result = immutable(input);
  expect(Object.getPrototypeOf(result)).toBe(Object.prototype);
  expect(Object.keys(result)).toEqual(["a"]);
  expect(() => immutable(Object.defineProperty({}, "hidden", { value: NaN, enumerable: false }))).toThrow();
});

it("rejects a cycle with InvalidData", () => {
  const object: Record<string, unknown> = {};
  object.self = object;
  expect(() => immutable(object)).toThrow(expect.objectContaining({ code: "InvalidData" }));
  const array: unknown[] = [];
  array.push({ array });
  expect(() => immutable(array)).toThrow(expect.objectContaining({ code: "InvalidData" }));
});

it("accepts deep acyclic nesting", () => {
  let input: unknown = 1;
  for (let i = 0; i < 200; i++) input = { input };
  expect(() => immutable(input)).not.toThrow();
});

it.each([
  { value: undefined }, { value: Infinity }, { value: BigInt(1) },
  { [Symbol("secret")]: 1 }, new Array(1), new Date(),
  Object.defineProperty({}, "value", { enumerable: true, get: () => 1 }),
])("rejects untrusted non-JSON input %#", input => {
  expect(() => assertJson(input)).toThrow();
  expect(() => immutable(input)).toThrow();
});

it("never proves a parent of an unproven slow-path child", () => {
  const values = Object.assign([], { extra: new Date(0) });
  const snapshot = immutable({ nested: { values } });
  expect(jsonSnapshots.has(snapshot)).toBe(false);
  expect(jsonSnapshots.has(snapshot.nested)).toBe(false);
  expect(immutable(snapshot).nested.values.extra).not.toBe(snapshot.nested.values.extra);
});

it("copies keys named like inherited read-only properties", () => {
  Object.defineProperty(Object.prototype, "tessarReadOnly", { value: 1, writable: false, configurable: true });
  try {
    const snapshot = immutable({ tessarReadOnly: "own" });
    expect(Object.hasOwn(snapshot, "tessarReadOnly")).toBe(true);
    expect(snapshot.tessarReadOnly).toBe("own");
  } finally { delete (Object.prototype as Record<string, unknown>).tessarReadOnly; }
});

it("rejects a key that disappears during the walk with InvalidData", () => {
  expect(() => immutable(new Proxy({}, { ownKeys: () => ["x"] }))).toThrow(expect.objectContaining({ code: "InvalidData" }));
  const input: Record<string, unknown> = {};
  Object.defineProperty(input, "first", {
    enumerable: true, value: new Proxy({}, {
      ownKeys() { delete input.second; return []; },
    })
  });
  input.second = 1;
  expect(() => immutable(input)).toThrow(expect.objectContaining({ code: "InvalidData" }));
});

it("accepts proxies of plain data as detached, frozen, proven copies", () => {
  const object = new Proxy({ a: [1, { b: 2 }] }, {});
  const array = new Proxy([1, { c: 3 }], {});
  for (const input of [object, array]) {
    const snapshot = immutable(input);
    expect(snapshot).not.toBe(input);
    expect(Object.isFrozen(snapshot)).toBe(true);
    expect(jsonSnapshots.has(snapshot)).toBe(true);
    expect(snapshot).toEqual(JSON.parse(JSON.stringify(input)));
  }
});

it("rejects a cycle in wide data quickly", () => {
  const cyclic: Record<string, unknown> = { big: Array.from({ length: 20000 }, () => ({ n: 1 })) };
  cyclic.self = cyclic;
  const started = performance.now();
  expect(() => immutable(cyclic)).toThrow(expect.objectContaining({ code: "InvalidData" }));
  expect(performance.now() - started).toBeLessThan(250);
});
