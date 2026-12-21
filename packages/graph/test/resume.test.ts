import { z } from "zod";
import { describe, expect, it } from "vitest";
import { append, defineNodeInterruption, END, Graph, last, Suspend, type GraphCheckpoint, type GraphInterrupt } from "../src/index.js";

const approval = defineNodeInterruption({
  id: "refund:approve",
  version: 1,
  payloadSchema: z.object({ amount: z.number(), currency: z.string().default("USD") }),
  responseSchema: z.object({ ok: z.boolean() }),
  resolve: (answer) => ({ approved: answer.ok }),
});
/** No payloadSchema: suspend takes no payload. */
const ask = defineNodeInterruption({
  id: "ask",
  version: 1,
  responseSchema: z.object({ ok: z.boolean() }),
  resolve: (answer) => ({ approved: answer.ok }),
});
const code = (value: string) => expect.objectContaining({ code: value });
const yes = (id: string) => ({ interrupt: { id, definitionId: "refund:approve" as const }, value: { ok: true } });
const yesAsk = (id: string) => ({ interrupt: { id, definitionId: "ask" as const }, value: { ok: true } });

function refundGraph(counter = { approve: 0, audit: 0 }) {
  return new Graph({ id: "refund", state: { amount: last(z.number().optional()), approved: last(z.boolean().optional()), log: append(z.string()) } })
    .node("check", () => ({ log: "check" }))
    .node("approve", (s, ctx) => { counter.approve++; return ctx.suspend(approval, { amount: s.amount! }); })
    .node("audit", () => { counter.audit++; return { log: "audit" }; })
    .node("refund", () => ({ log: "refund" }))
    .edge("check", ["approve", "audit"])
    .edge(["approve", "audit"], "refund")
    .edge("refund", END)
    .interruption(approval)
    .start("check");
}
/** Narrows an outcome to a suspended one, whose checkpoint is set. */
const suspendedOf = ({ status, interrupts, checkpoint }: { status: string; interrupts: readonly GraphInterrupt[]; checkpoint: GraphCheckpoint | null }) => {
  if (status !== "suspended" || !checkpoint) throw new Error("expected a suspended run");
  return { status, interrupts, checkpoint };
};
const suspended = async (graph = refundGraph()) => suspendedOf(await graph.run({ amount: 500 }));
const failedWith = (error: Record<string, unknown>) => expect.objectContaining({ status: "failed", error: expect.objectContaining(error) });

describe("node suspend and resume", () => {
  it("suspend returns checkpoint and interrupts", async () => {
    const result = await suspended();
    expect(result.status).toBe("suspended");
    expect(result.interrupts).toEqual([
      { id: "1:approve", node: "approve", definitionId: "refund:approve", definitionVersion: 1, payload: { amount: 500, currency: "USD" }, responseJsonSchema: approval.responseJsonSchema },
    ]);
    expect(JSON.parse(JSON.stringify(result.checkpoint))).toEqual(result.checkpoint);
  });

  it("resume resolves the answer into state and does not rerun the node", async () => {
    const counter = { approve: 0, audit: 0 };
    const graph = refundGraph(counter);
    const first = await suspended(graph);
    const done = await graph.run({ resume: { checkpoint: first.checkpoint, answers: [yes("1:approve")] } });
    expect(done.status).toBe("completed");
    expect(done.state.approved).toBe(true);
    expect(counter.approve).toBe(1);
  });

  it("siblings of a suspended node finish and their updates survive resume", async () => {
    const counter = { approve: 0, audit: 0 };
    const graph = refundGraph(counter);
    const done = await graph.run({ resume: { checkpoint: (await suspended(graph)).checkpoint, answers: [{ interrupt: { id: "1:approve", definitionId: "refund:approve" }, value: { ok: false } }] } });
    expect(done.state.log).toEqual(["check", "audit", "refund"]);
    expect(counter.audit).toBe(1);
  });

  it("several nodes suspend in one step and a missing answer is InvalidConfiguration naming it", async () => {
    const vote = defineNodeInterruption({ ...ask, resolve: (answer) => ({ votes: answer.ok }) });
    const graph = new Graph({ id: "two", state: { votes: append(z.boolean()) } })
      .node("a", (_s, ctx) => ctx.suspend(vote))
      .node("b", (_s, ctx) => ctx.suspend(vote))
      .edge("a", END).edge("b", END).interruption(vote).start(["a", "b"]);
    const result = suspendedOf(await graph.run({}));
    expect(result.interrupts.map((interrupt) => interrupt.id)).toEqual(["0:a", "0:b"]);
    await expect(graph.run({ resume: { checkpoint: result.checkpoint, answers: [yesAsk("0:a")] } })).rejects.toMatchObject({ code: "InvalidConfiguration", message: expect.stringContaining("0:b") });
    expect((await graph.run({ resume: { checkpoint: result.checkpoint, answers: [yesAsk("0:a"), yesAsk("0:b")] } })).status).toBe("completed");
  });

  it("an answer that fails its schema is InvalidData with target response and changes nothing", async () => {
    const graph = refundGraph();
    const { checkpoint } = await suspended(graph);
    await expect(graph.run({ resume: { checkpoint, answers: [{ interrupt: { id: "1:approve", definitionId: "refund:approve" }, value: { ok: "yes" } as never }] } }))
      .rejects.toMatchObject({ code: "InvalidData", details: { target: "response", interruptId: "1:approve", issues: ["ok: expected boolean"] } });
    expect((await graph.run({ resume: { checkpoint, answers: [yes("1:approve")] } })).status).toBe("completed");
  });

  it("an answer for an unknown interrupt is InterruptNotFound", async () => {
    const graph = refundGraph();
    const { checkpoint } = await suspended(graph);
    await expect(graph.run({ resume: { checkpoint, answers: [yes("1:approve"), yes("9:typo")] } })).rejects.toEqual(code("InterruptNotFound"));
  });

  it("answers must be an array of { interrupt, value }", async () => {
    const graph = refundGraph();
    const { checkpoint } = await suspended(graph);
    await expect(graph.run({ resume: { checkpoint, answers: { "1:approve": { ok: true } } as never } })).rejects.toEqual(code("InvalidConfiguration"));
  });

  it("resolve throwing is GraphNodeFailed", async () => {
    const broken = defineNodeInterruption({ ...approval, resolve: () => { throw new Error("resolve"); } });
    const graph = new Graph({ id: "g", state: { approved: last(z.boolean().optional()) } })
      .node("a", (_s, ctx) => ctx.suspend(broken, { amount: 1 })).edge("a", END).interruption(broken).start("a");
    const { checkpoint } = suspendedOf(await graph.run({}));
    expect(await graph.run({ resume: { checkpoint, answers: [yes("0:a")] } })).toEqual(failedWith({ code: "GraphNodeFailed", details: expect.objectContaining({ node: "a" }) }));
  });

  it("resume rejects foreign, stale or no longer registered checkpoints as ResumeIncompatible", async () => {
    const graph = refundGraph();
    const { checkpoint } = await suspended(graph);
    const answers = [yes("1:approve")];
    const variants: GraphCheckpoint[] = [
      { ...checkpoint, graphId: "other" },
      { ...checkpoint, version: 1 as 2 },
      { ...checkpoint, pending: { ...checkpoint.pending, nodes: ["ghost"] } },
      { ...checkpoint, pending: { ...checkpoint.pending, suspended: [{ ...checkpoint.pending.suspended[0]!, definitionId: "refund:approve", definitionVersion: 9 }] } },
    ];
    for (const variant of variants)
      await expect(graph.run({ resume: { checkpoint: variant, answers } })).rejects.toEqual(code("ResumeIncompatible"));
  });

  it("maxSteps counts across resume", async () => {
    const graph = new Graph({ id: "g", state: { approved: last(z.boolean().optional()) } })
      .node("a", () => ({})).node("b", () => ({}))
      .node("approve", (_s, ctx) => ctx.suspend(ask))
      .node("c", () => ({}))
      .edge("a", "b").edge("b", "approve").edge("approve", "c").edge("c", END)
      .interruption(ask).start("a");
    const { checkpoint } = suspendedOf(await graph.run({}));
    expect(checkpoint.step).toBe(2);
    expect(await graph.run({ resume: { checkpoint, answers: [yesAsk("2:approve")] } }, { maxSteps: 3 })).toEqual(failedWith({ code: "GraphStepLimit" }));
  });

  it("the suspend payload is parsed by payloadSchema and resolve gets the parsed payload", async () => {
    let seen: unknown;
    const priced = defineNodeInterruption({ ...approval, resolve: (answer, payload) => { seen = payload; return { approved: answer.ok }; } });
    const graph = new Graph({ id: "g", state: { approved: last(z.boolean().optional()) } })
      .node("a", (_s, ctx) => ctx.suspend(priced, { amount: 3 })).edge("a", END).interruption(priced).start("a");
    const { checkpoint, interrupts } = suspendedOf(await graph.run({}));
    expect(interrupts[0]!.payload).toEqual({ amount: 3, currency: "USD" });
    await graph.run({ resume: { checkpoint, answers: [yes("0:a")] } });
    expect(seen).toEqual({ amount: 3, currency: "USD" });
  });

  it("a payload that fails payloadSchema is InvalidData with target payload", async () => {
    const graph = new Graph({ id: "g", state: { approved: last(z.boolean().optional()) } })
      .node("a", (_s, ctx) => ctx.suspend(approval, { amount: "3" } as never)).edge("a", END).interruption(approval).start("a");
    expect(await graph.run({})).toMatchObject({ status: "failed", error: { code: "InvalidData", details: { target: "payload", node: "a", issues: ["amount: expected number"] } } });
  });

  it("a Suspend built without ctx.suspend is held to the same payload rule", async () => {
    const graph = new Graph({ id: "g", state: { approved: last(z.boolean().optional()) } })
      .node("a", () => new Suspend(approval, { amount: 3 })).edge("a", END).interruption(approval).start("a");
    const { interrupts, checkpoint } = suspendedOf(await graph.run({}));
    expect(interrupts[0]!.payload).toEqual({ amount: 3, currency: "USD" });
    expect(checkpoint.pending.suspended[0]!.payload).toEqual({ amount: 3, currency: "USD" });
    const bad = new Graph({ id: "g", state: { approved: last(z.boolean().optional()) } })
      .node("a", () => new Suspend(approval, { amount: "3" })).edge("a", END).interruption(approval).start("a");
    expect(await bad.run({})).toMatchObject({ status: "failed", error: { code: "InvalidData", details: { target: "payload", node: "a", issues: ["amount: expected number"] } } });
  });

  it("without payloadSchema the stored payload is null and a payload is InvalidData", async () => {
    const graph = new Graph({ id: "g", state: { approved: last(z.boolean().optional()) } })
      .node("a", (_s, ctx) => ctx.suspend(ask)).edge("a", END).interruption(ask).start("a");
    const result = suspendedOf(await graph.run({}));
    expect(result.interrupts[0]!.payload).toBeNull();
    expect(result.checkpoint.pending.suspended[0]!.payload).toBeNull();
    const extra = new Graph({ id: "g", state: { approved: last(z.boolean().optional()) } })
      .node("a", (_s, ctx) => (ctx.suspend as (definition: typeof ask, payload: unknown) => never)(ask, { n: 1 })).edge("a", END).interruption(ask).start("a");
    expect(await extra.run({})).toMatchObject({ status: "failed", error: { code: "InvalidData", details: { target: "payload", node: "a" } } });
  });

  it("suspending with an unregistered interruption is GraphInvalid", async () => {
    const graph = new Graph({ id: "g", state: { approved: last(z.boolean().optional()) } })
      .node("a", (_s, ctx) => ctx.suspend(ask)).edge("a", END).start("a");
    expect(await graph.run({})).toEqual(failedWith({ code: "GraphInvalid" }));
  });

  it("a resume stream emits node.end for resolved nodes then step.end", async () => {
    const graph = refundGraph();
    const { checkpoint } = await suspended(graph);
    const types: string[] = [];
    for await (const event of graph.stream({ resume: { checkpoint, answers: [yes("1:approve")] } }))
      types.push(event.type + (event.type === "node.end" ? ":" + event.node : ""));
    expect(types).toEqual(["graph.started", "node.end:approve", "step.end", "step.start", "node.end:refund", "step.end", "graph.end"]);
  });

  it("a resolution that is not an object fails with InvalidData, as on a run", async () => {
    const bad = defineNodeInterruption({ id: "bad", version: 1, responseSchema: z.unknown(), resolve: () => 42 as never });
    const graph = new Graph({ id: "g", state: { n: last(z.number().optional()) } })
      .node("a", (_s, ctx) => ctx.suspend(bad)).edge("a", END).interruption(bad).start("a");
    const { checkpoint } = suspendedOf(await graph.run({}));
    expect(await graph.run({ resume: { checkpoint, answers: [{ interrupt: { id: "0:a", definitionId: "bad" }, value: 1 }] } })).toMatchObject({ status: "failed", error: { code: "InvalidData", details: { target: "update", node: "a" } } });
  });

  it("a field set to undefined beside a suspended node is not a write on resume either", async () => {
    const graph = new Graph({ id: "g", state: { approved: last(z.boolean().optional()), n: last(z.number().optional()) } })
      .node("clear", () => ({ n: undefined })).node("approve", (_s, ctx) => ctx.suspend(ask))
      .edge("clear", END).edge("approve", END).interruption(ask).start(["clear", "approve"]);
    const { checkpoint } = suspendedOf(await graph.run({ n: 1 }));
    const resumed = await graph.run({ resume: { checkpoint, answers: [yesAsk("0:approve")] } });
    expect(resumed.state).toEqual({ approved: true, n: 1 });
  });
});
