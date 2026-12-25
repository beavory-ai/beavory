import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { BeavoryError } from "@beavory/core";
import { append, END, Graph, initialState, last, mergeStep, reduce, BeavoryGraphError } from "../src/index.js";

const sum = (a: number, b: number) => a + b;
const shape = () => ({ q: last(z.string()), notes: append(z.string()), n: reduce(z.number(), sum, 0) });
const invalidData = (target: string, issue: RegExp, details: Record<string, unknown> = {}) =>
  expect.objectContaining({ code: "InvalidData", details: expect.objectContaining({ target, issues: [expect.stringMatching(issue)], ...details }) });

describe("state reducers", () => {
  it("last replaces, append concatenates, reduce folds", () => {
    const state = shape();
    const s0 = initialState(state, { q: "a" });
    expect(s0).toEqual({ q: "a", notes: [], n: 0 });
    const s1 = mergeStep(state, s0, [["n1", { q: "b", notes: "x" }], ["n2", { notes: ["y", "z"], n: 5 }]]);
    expect(s1).toEqual({ q: "b", notes: ["x", "y", "z"], n: 5 });
  });

  it("append never mutates the previous array", () => {
    const state = { b: append(z.string()) };
    const s0 = initialState(state, { b: ["a"] });
    mergeStep(state, s0, [["n", { b: "b" }]]);
    expect(s0.b).toEqual(["a"]);
  });

  it("reduce starts from its parsed initial value", () => {
    const state = { n: reduce(z.number().default(3), sum, undefined) };
    expect(initialState(state, {})).toEqual({ n: 3 });
    expect(() => reduce(z.number(), sum, "x" as never)).toThrow(expect.objectContaining({ code: "InvalidConfiguration" }));
  });

  it("reduce rejects an initial value whose parsed output is not JSON", () => {
    expect(() => reduce(z.number().transform((n) => new Date(n)), (_a, b) => b, 0)).toThrow(expect.objectContaining({ code: "InvalidConfiguration" }));
  });

  it("rejects a reducer schema that is not a Zod schema", () => {
    expect(() => last({} as never)).toThrow(expect.objectContaining({ code: "InvalidConfiguration" }));
  });

  it("two writes to a last field in one step conflict before merging", () => {
    const state = { a: last(z.number()) };
    expect(() => mergeStep(state, { a: 0 }, [["x", { a: 1 }], ["y", { a: 1 }]]))
      .toThrow(expect.objectContaining({ code: "GraphStateConflict" }));
  });

  it("an undefined field is no write", () => {
    const state = { a: last(z.number()) };
    expect(mergeStep(state, { a: 0 }, [["x", { a: undefined }], ["y", { a: 1 }]])).toEqual({ a: 1 });
  });

  it("an update is parsed with its field schema", () => {
    expect(() => mergeStep(shape(), initialState(shape(), { q: "a" }), [["x", { n: "x" } as never]]))
      .toThrow(invalidData("update", /^n:/, { node: "x" }));
    expect(() => mergeStep(shape(), initialState(shape(), { q: "a" }), [["x", { notes: [1] } as never]]))
      .toThrow(invalidData("update", /^notes:/, { node: "x" }));
    const state = { len: last(z.string().transform((s) => s.length)) };
    expect(mergeStep(state, { len: 0 }, [["x", { len: "abc" }]])).toEqual({ len: 3 });
  });

  it("a reduce result that is not JSON is an update issue of the writing node", () => {
    const infinite = { n: reduce(z.number(), () => Infinity, 0) };
    expect(() => mergeStep(infinite, { n: 0 }, [["x", { n: 1 }]])).toThrow(invalidData("update", /./, { node: "x" }));
    const dated = { at: reduce(z.any(), () => new Date(), null) };
    expect(() => mergeStep(dated, { at: null }, [["x", {}], ["y", { at: 1 }]])).toThrow(invalidData("update", /./, { node: "y" }));
  });

  it("unknown and inherited update keys are update issues", () => {
    for (const key of ["b", "constructor", "toString", "__proto__"])
      expect(() => mergeStep({ a: last(z.number()) }, { a: 0 }, [["x", JSON.parse(`{"${key}":1}`)]]))
        .toThrow(invalidData("update", /./, { node: "x" }));
  });

  it("initialState parses input with the composed schema", () => {
    expect(() => initialState({ a: last(z.number().optional()) }, { z: 1 } as never)).toThrow(invalidData("input", /./));
    expect(() => initialState({ a: last(z.unknown()) }, { a: new Date() })).toThrow(invalidData("input", /./));
    expect(() => initialState({ log: append(z.string()) }, { log: 5 } as never)).toThrow(invalidData("input", /^log:/));
  });

  it("BeavoryGraphError is a BeavoryError", () => {
    expect(new BeavoryGraphError("GraphInvalid", "x")).toBeInstanceOf(BeavoryError);
  });
});

describe("graph state from schemas", () => {
  const graph = (node: () => unknown = () => ({})) =>
    new Graph({ id: "g", state: shape() }).node("a", node as never).edge("a", END).start("a");

  it("rejects input before any node runs", async () => {
    const node = vi.fn(() => ({}));
    await expect(graph(node).run({} as never)).rejects.toEqual(invalidData("input", /^q:/));
    expect(node).not.toHaveBeenCalled();
  });

  it("rejects input that breaks a field's input rule", async () => {
    await expect(graph().run({ q: "a", notes: "x" } as never)).rejects.toEqual(invalidData("input", /^notes:/));
    await expect(graph().run({ q: undefined } as never)).rejects.toEqual(invalidData("input", /^q:/));
    await expect(graph().run({ q: "a", extra: 1 } as never)).rejects.toEqual(invalidData("input", /./));
  });

  it("fails a bad update with the writing node", async () => {
    const errorOf = async (run: Promise<{ status: string; error: unknown }>) => {
      const outcome = await run;
      expect(outcome.status).toBe("failed");
      return outcome.error;
    };
    expect(await errorOf(graph(() => ({ n: "x" })).run({ q: "a" }))).toEqual(invalidData("update", /^n:/, { node: "a" }));
    expect(await errorOf(graph(() => ({ ghost: 1 })).run({ q: "a" }))).toEqual(invalidData("update", /./, { node: "a" }));
    expect(await errorOf(graph(() => [1]).run({ q: "a" }))).toEqual(invalidData("update", /./, { node: "a" }));
    const infinite = new Graph({ id: "g", state: { n: reduce(z.number(), () => Infinity, 0) } })
      .node("a", () => ({ n: 1 })).edge("a", END).start("a");
    expect(await errorOf(infinite.run({}))).toEqual(invalidData("update", /./, { node: "a" }));
  });

  it("stores the schema output of input and updates", async () => {
    let seen: unknown;
    const lengths = new Graph({ id: "g", state: { len: last(z.string().transform((s) => s.length)) } })
      .node("a", (state) => { seen = state.len; return { len: "hello" }; }).edge("a", END).start("a");
    expect(await lengths.run({ len: "abc" })).toMatchObject({ status: "completed", state: { len: 5 } });
    expect(seen).toBe(3);
  });

  it("describes the input side of the composed schema", () => {
    expect(graph().describe().inputJsonSchema).toMatchObject({ type: "object", required: ["q"], additionalProperties: false });
  });
});

it("a field with a default keeps its value when a node does not write it", () => {
  const state = {
    confidence: last(z.number().default(0)),
    region: last(z.string().catch("eu")),
    tries: reduce(z.number().default(5), sum, 0),
    result: last(z.string().optional()),
    note: last(z.string().optional()),
  };
  const before = { confidence: 0.97, region: "us", tries: 1, result: undefined, note: undefined };
  expect(mergeStep(state, before, [["refund", { result: "opened", confidence: undefined }], ["notify", { note: "sent" }]]))
    .toEqual({ confidence: 0.97, region: "us", tries: 1, result: "opened", note: "sent" });
  expect(mergeStep(state, before, [["classify", { confidence: 0.5 }]])).toMatchObject({ confidence: 0.5, region: "us" });
});
