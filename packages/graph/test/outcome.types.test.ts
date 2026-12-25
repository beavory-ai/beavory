import { expectTypeOf, it } from "vitest";
import { z } from "zod";
import type { ErrorInfo, JsonValue, StreamOutcome } from "@beavory/core";
import {
  defineNodeInterruption, END, Graph, last, type GraphCheckpoint, type GraphEvent, type GraphInterrupt, type GraphInterruptOf, type GraphOutcome, type GraphState,
} from "../src/index.js";

const approve = defineNodeInterruption({
  id: "approve",
  version: 1,
  payloadSchema: z.object({ amount: z.number() }),
  responseSchema: z.object({ ok: z.boolean() }),
  resolve: (answer) => ({ approved: answer.ok }),
});
const graph = new Graph({ id: "typed", state: { approved: last(z.boolean().optional()), note: last(z.string().optional()) } })
  .node("ask", (_s, ctx) => ctx.suspend(approve, { amount: 5 }), { progressSchema: z.object({ pct: z.number() }) })
  .node("plain", () => ({ note: "x" }))
  .edge("ask", END).edge("plain", END).start(["ask", "plain"])
  .interruption(approve);

it("types the outcome from the graph", () => {
  if (false) {
    void (async () => {
      const outcome = await graph.run({});
      expectTypeOf(outcome).toEqualTypeOf<GraphOutcome<typeof graph>>();
      expectTypeOf(outcome.state).toEqualTypeOf<GraphState<typeof graph>>();
      expectTypeOf(outcome.status).toEqualTypeOf<"completed" | "suspended" | "stopped" | "failed" | "cancelled">();
      expectTypeOf(outcome.reason).toEqualTypeOf<string | null>();
      expectTypeOf(outcome.checkpoint).toEqualTypeOf<GraphCheckpoint | null>();
      expectTypeOf(outcome.error).toEqualTypeOf<ErrorInfo | null>();
      expectTypeOf(outcome.endedAt).toEqualTypeOf<string | null>();
      if (outcome.status === "suspended") {
        const interrupt = outcome.interrupts[0]!;
        expectTypeOf(interrupt).toEqualTypeOf<GraphInterruptOf<typeof graph>>();
        expectTypeOf(interrupt.payload).toEqualTypeOf<{ amount: number }>();
      }
    });
  }
});

it("shares the Agent outcome's status values and reason; only the Agent has interrupted", () => {
  // An unknown tool outcome interrupts an Agent; a graph node has no such state.
  expectTypeOf<GraphOutcome["status"]>().toEqualTypeOf<Exclude<StreamOutcome["status"], "interrupted">>();
  expectTypeOf<GraphOutcome["reason"]>().toEqualTypeOf<StreamOutcome["reason"]>();
  expectTypeOf<GraphOutcome["error"]>().toEqualTypeOf<StreamOutcome["error"]>();
});

it("types stream events and narrows node.progress by node", () => {
  if (false) {
    void (async () => {
      for await (const event of graph.stream({})) {
        expectTypeOf(event).toEqualTypeOf<GraphEvent<typeof graph>>();
        if (event.type === "node.progress") {
          if (event.node === "ask") expectTypeOf(event.progress).toEqualTypeOf<{ pct: number }>();
          else {
            expectTypeOf(event.node).toEqualTypeOf<"plain">();
            expectTypeOf(event.progress).toEqualTypeOf<JsonValue>();
          }
        }
        if (event.type === "graph.end" || event.type === "graph.suspended") expectTypeOf(event.outcome).toEqualTypeOf<GraphOutcome<typeof graph>>();
        if (event.type === "step.end") expectTypeOf(event.state).toEqualTypeOf<GraphState<typeof graph>>();
      }
    });
  }
});

it("an untyped outcome or event takes any graph's, optional fields included", () => {
  expectTypeOf<GraphOutcome["state"]>().toEqualTypeOf<Readonly<Record<string, unknown>>>();
  expectTypeOf<GraphOutcome["interrupts"]>().toEqualTypeOf<readonly GraphInterrupt[]>();
  expectTypeOf<Extract<GraphEvent, { type: "node.progress" }>["progress"]>().toEqualTypeOf<JsonValue>();
});

it("an untyped outcome or event accepts a graph with optional fields", () => {
  if (false) {
    void (async () => {
      const log = (_outcome: GraphOutcome) => { };
      const onEvent = (_event: GraphEvent) => { };
      const outcome: GraphOutcome = await graph.run({});
      log(await graph.run({}));
      for await (const event of graph.stream({})) onEvent(event);
      void outcome;
    });
  }
});

it("takes { resume } with the graph's answers", () => {
  if (false) {
    const checkpoint = {} as GraphCheckpoint;
    void graph.run({ resume: { checkpoint, answers: [{ interrupt: { id: "0:ask", definitionId: "approve" }, value: { ok: true } }] } });
    // @ts-expect-error the answer follows the interruption's responseSchema
    void graph.run({ resume: { runId: "r1", answers: [{ interrupt: { id: "0:ask", definitionId: "approve" }, value: { ok: "yes" } }] } });
    // @ts-expect-error a resume names a runId or a checkpoint
    void graph.run({ resume: { answers: [] } });
  }
});
