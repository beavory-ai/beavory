import { expectTypeOf, it } from "vitest";
import { z } from "zod";
import type { JsonObject, JsonValue } from "@beavory/core";
import { defineNodeInterruption, END, Graph, last, type GraphAnswer, type GraphCheckpoint, type GraphInterruptOf } from "../src/index.js";

const approve = defineNodeInterruption({
  id: "approve",
  version: 1,
  payloadSchema: z.object({ amount: z.number(), currency: z.string().default("USD") }),
  responseSchema: z.object({ ok: z.boolean() }),
  resolve: (answer, payload) => {
    expectTypeOf(payload).toEqualTypeOf<{ amount: number; currency: string }>();
    return { approved: answer.ok };
  },
});
const confirm = defineNodeInterruption({
  id: "confirm",
  version: 1,
  responseSchema: z.string(),
  resolve: (_answer, payload) => {
    expectTypeOf(payload).toEqualTypeOf<null>();
    return {};
  },
});
const state = { approved: last(z.boolean().optional()) };
const graph = new Graph({ id: "typed", state })
  .node("ask", (_s, ctx) => ctx.suspend(approve, { amount: 5 }), { progressSchema: z.object({ pct: z.number() }) })
  .node("check", (_s, ctx) => ctx.suspend(confirm))
  .edge("ask", END).edge("check", END).start(["ask", "check"])
  .interruption(approve).interruption(confirm);

it("types ctx.progress from the node's progressSchema, any JSON without one", () => {
  if (false) {
    new Graph({ id: "p", state }).node("a", (_s, ctx) => {
      ctx.progress({ pct: 1 });
      // @ts-expect-error progress follows the node's progressSchema
      ctx.progress({ pct: "1" });
    }, { progressSchema: z.object({ pct: z.number() }) });
    new Graph({ id: "p", state }).node("a", (_s, ctx) => {
      expectTypeOf(ctx.progress).parameter(0).toEqualTypeOf<JsonValue>();
    });
  }
});

it("types the suspend payload from payloadSchema and takes none without one", () => {
  if (false) {
    new Graph({ id: "s", state }).node("a", (_s, ctx) => {
      // @ts-expect-error amount is a number
      void ctx.suspend(approve, { amount: "5" });
      // @ts-expect-error a payloadSchema needs its payload
      void ctx.suspend(approve);
      // @ts-expect-error without payloadSchema suspend takes no payload
      void ctx.suspend(confirm, { anything: 1 });
      return ctx.suspend(confirm);
    });
  }
});

it("narrows GraphInterruptOf by definitionId and correlates GraphAnswer", () => {
  const read = (interrupt: GraphInterruptOf<typeof graph>) => {
    expectTypeOf(interrupt.responseJsonSchema).toEqualTypeOf<JsonObject>();
    if (interrupt.definitionId === "approve") expectTypeOf(interrupt.payload).toEqualTypeOf<{ amount: number; currency: string }>();
    else {
      expectTypeOf(interrupt.definitionId).toEqualTypeOf<"confirm">();
      expectTypeOf(interrupt.payload).toEqualTypeOf<null>();
    }
  };
  void read;
  const answers: GraphAnswer<typeof graph>[] = [
    { interrupt: { id: "0:ask", definitionId: "approve" }, value: { ok: true } },
    { interrupt: { id: "0:check", definitionId: "confirm" }, value: "yes" },
    // @ts-expect-error the answer follows the narrowed interrupt's responseSchema
    { interrupt: { id: "0:check", definitionId: "confirm" }, value: { ok: true } },
    // @ts-expect-error only registered interruptions can be answered
    { interrupt: { id: "0:x", definitionId: "other" }, value: "yes" },
  ];
  if (false) {
    const checkpoint = {} as GraphCheckpoint;
    void graph.run({ resume: { checkpoint, answers } });
    // @ts-expect-error resume takes the graph's answers, not a record keyed by interrupt id
    void graph.run({ resume: { checkpoint, answers: { "0:ask": { ok: true } } } });
  }
});

it("untyped graphs take any JSON answer by interrupt id", () => {
  expectTypeOf<GraphAnswer>().toEqualTypeOf<{ interrupt: { id: string }; value: JsonValue }>();
});
