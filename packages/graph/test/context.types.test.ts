import { expectTypeOf, it } from "vitest";
import { z } from "zod";
import { END, Graph, last, type GraphCheckpoint } from "../src/index.js";

const state = { seen: last(z.string().optional()) };
const contextSchema = z.object({ tenantId: z.string(), region: z.string().default("eu") });

it("types ctx.context as the contextSchema output, null without one", () => {
  if (false) {
    new Graph({ id: "c", state, contextSchema }).node("a", (_s, ctx) => {
      expectTypeOf(ctx.context).toEqualTypeOf<{ tenantId: string; region: string }>();
    });
    new Graph({ id: "c", state }).node("a", (_s, ctx) => {
      expectTypeOf(ctx.context).toEqualTypeOf<null>();
    });
  }
});

it("types the context option as the contextSchema input", () => {
  if (false) {
    const graph = new Graph({ id: "c", state, contextSchema }).node("a", () => {}).edge("a", END).start("a");
    void graph.run({}, { context: { tenantId: "t1" } });
    // @ts-expect-error tenantId is a string
    void graph.run({}, { context: { tenantId: 1 } });
    void graph.stream({}, { context: { tenantId: "t1", region: "us" } });
    const checkpoint = {} as GraphCheckpoint;
    // @ts-expect-error tenantId is required
    void graph.run({ resume: { checkpoint, answers: [] } }, { context: { region: "us" } });
    const plain = new Graph({ id: "p", state }).node("a", () => {}).edge("a", END).start("a");
    // @ts-expect-error a graph without a contextSchema takes no context
    void plain.run({}, { context: { tenantId: "t1" } });
  }
});
