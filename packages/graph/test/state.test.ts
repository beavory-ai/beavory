import { describe, expect, it } from "vitest";
import { TessarError } from "@tessar/core";
import { append, initialState, last, mergeStep, reduce, TessarGraphError } from "../src/index.js";

describe("state reducers", () => {
  it("last replaces, append concatenates, reduce folds", () => {
    const shape = { a: last<number>(), b: append<string>(), c: reduce((x: number, y: number) => x + y, 10) };
    const s0 = initialState(shape, { a: 1 });
    expect(s0).toEqual({ a: 1, b: [], c: 10 });
    const s1 = mergeStep(shape, s0, [["n1", { a: 2, b: "x" }], ["n2", { b: ["y", "z"], c: 5 }]]);
    expect(s1).toEqual({ a: 2, b: ["x", "y", "z"], c: 15 });
  });

  it("append never mutates the previous array", () => {
    const shape = { b: append<string>() };
    const s0 = initialState(shape, { b: ["a"] });
    mergeStep(shape, s0, [["n", { b: "b" }]]);
    expect(s0.b).toEqual(["a"]);
  });

  it("two writes to a last field in one step conflict before merging", () => {
    const shape = { a: last<number>() };
    expect(() => mergeStep(shape, { a: 0 }, [["x", { a: 1 }], ["y", { a: 1 }]]))
      .toThrow(expect.objectContaining({ code: "GraphStateConflict" }));
  });

  it("an explicit undefined counts as a write", () => {
    const shape = { a: last<number>() };
    expect(() => mergeStep(shape, { a: 0 }, [["x", { a: undefined }], ["y", { a: 1 }]]))
      .toThrow(expect.objectContaining({ code: "GraphStateConflict" }));
  });

  it("unknown update keys are rejected", () => {
    expect(() => mergeStep({ a: last<number>() }, { a: 0 }, [["x", { b: 1 }]]))
      .toThrow(expect.objectContaining({ code: "GraphInvalidUpdate" }));
  });

  it("inherited object keys are unknown update keys", () => {
    for (const key of ["constructor", "toString", "__proto__"])
      expect(() => mergeStep({ a: last<number>() }, { a: 0 }, [["x", JSON.parse(`{"${key}":1}`)]]))
        .toThrow(expect.objectContaining({ code: "GraphInvalidUpdate" }));
  });

  it("initialState rejects unknown keys and non-JSON values", () => {
    expect(() => initialState({ a: last<number>() }, { z: 1 } as never))
      .toThrow(expect.objectContaining({ code: "GraphInvalidInput" }));
    expect(() => initialState({ a: last<object>() }, { a: new Date() }))
      .toThrow(expect.objectContaining({ code: "GraphInvalidInput" }));
  });

  it("append input must be an array", () => {
    expect(() => initialState({ log: append<string>() }, { log: 5 } as never))
      .toThrow(expect.objectContaining({ code: "GraphInvalidInput" }));
  });

  it("TessarGraphError is a TessarError", () => {
    expect(new TessarGraphError("GraphInvalid", "x")).toBeInstanceOf(TessarError);
  });
});
