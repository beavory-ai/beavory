import { expectTypeOf, it } from "vitest";
import { z } from "zod";
import { append, Graph, last, reduce, type GraphInput, type GraphState } from "../src/index.js";

const graph = new Graph({
  id: "g",
  state: { q: last(z.string()), notes: append(z.string()), n: reduce(z.number(), (a, b) => a + b, 0) },
});

it("types run input, state and updates from the reducer schemas", () => {
  expectTypeOf<GraphInput<typeof graph>>().toEqualTypeOf<{ q: string; notes?: string[]; n?: number }>();
  expectTypeOf<GraphState<typeof graph>>().toEqualTypeOf<{ q: string; notes: string[]; n: number }>();
  if (false) {
    graph.node("one", () => ({ notes: "x" }));
    graph.node("many", () => ({ notes: ["x"] }));
    // @ts-expect-error q is a string
    graph.node("bad", () => ({ q: 1 }));
    // @ts-expect-error q is required run input
    void graph.run({});
  }
});
