import { describe, expect, it } from "vitest";
import { append, defineNodeInterruption, END, Graph, last, type GraphCheckpoint, type SuspendedResult } from "../src/index.js";

const approval = defineNodeInterruption({
  id: "refund:approve",
  version: 1,
  response: {
    jsonSchema: { type: "object" },
    parse: (value) => {
      if (!value || typeof (value as { ok?: unknown }).ok !== "boolean") throw new Error("expected { ok: boolean }");
      return value as { ok: boolean };
    },
  },
  resolve: (answer: { ok: boolean }) => ({ approved: answer.ok }),
});
const code = (value: string) => expect.objectContaining({ code: value });

function refundGraph(counter = { approve: 0, audit: 0 }) {
  return new Graph({ id: "refund", state: { amount: last<number>(), approved: last<boolean>(), log: append<string>() } })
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
const suspended = async (graph = refundGraph()) => (await graph.run({ amount: 500 })) as SuspendedResult<any>;

describe("node suspend and resume", () => {
  it("suspend returns checkpoint and interrupts", async () => {
    const result = await suspended();
    expect(result.status).toBe("suspended");
    expect(result.interrupts).toEqual([
      { id: "1:approve", node: "approve", interruption: { id: "refund:approve", version: 1 }, payload: { amount: 500 } },
    ]);
    expect(JSON.parse(JSON.stringify(result.checkpoint))).toEqual(result.checkpoint);
    expect(result.steps).toHaveLength(1);
  });

  it("resume resolves the answer into state and does not rerun the node", async () => {
    const counter = { approve: 0, audit: 0 };
    const graph = refundGraph(counter);
    const first = await suspended(graph);
    const done = await graph.resume(first.checkpoint, { "1:approve": { ok: true } });
    expect(done.status).toBe("completed");
    expect(done.state.approved).toBe(true);
    expect(counter.approve).toBe(1);
  });

  it("siblings of a suspended node finish and their updates survive resume", async () => {
    const counter = { approve: 0, audit: 0 };
    const graph = refundGraph(counter);
    const done = await graph.resume((await suspended(graph)).checkpoint, { "1:approve": { ok: false } });
    expect(done.state.log).toEqual(["check", "audit", "refund"]);
    expect(counter.audit).toBe(1);
  });

  it("several nodes suspend in one step and all need answers", async () => {
    const graph = new Graph({ id: "two", state: { approved: last<boolean>() } })
      .node("a", (_s, ctx) => ctx.suspend(approval, { n: 1 }))
      .node("b", (_s, ctx) => ctx.suspend(approval, { n: 2 }))
      .edge("a", END).edge("b", END).interruption(approval).start(["a", "b"]);
    const result = (await graph.run({})) as SuspendedResult<any>;
    expect(result.interrupts.map((interrupt) => interrupt.id)).toEqual(["0:a", "0:b"]);
    await expect(graph.resume(result.checkpoint, { "0:a": { ok: true } })).rejects.toEqual(code("GraphInvalidResume"));
  });

  it("parse failure is GraphInvalidResume and changes nothing", async () => {
    const graph = refundGraph();
    const { checkpoint } = await suspended(graph);
    await expect(graph.resume(checkpoint, { "1:approve": { ok: "yes" } })).rejects.toEqual(code("GraphInvalidResume"));
    expect((await graph.resume(checkpoint, { "1:approve": { ok: true } })).status).toBe("completed");
  });

  it("rejects answers for unknown interrupts", async () => {
    const graph = refundGraph();
    const { checkpoint } = await suspended(graph);
    await expect(graph.resume(checkpoint, { "1:approve": { ok: true }, "9:typo": {} })).rejects.toEqual(code("GraphInvalidResume"));
  });

  it("resolve throwing is GraphNodeFailed", async () => {
    const broken = defineNodeInterruption({ ...approval, resolve: () => { throw new Error("resolve"); } });
    const graph = new Graph({ id: "g", state: { approved: last<boolean>() } })
      .node("a", (_s, ctx) => ctx.suspend(broken, {})).edge("a", END).interruption(broken).start("a");
    const { checkpoint } = (await graph.run({})) as SuspendedResult<any>;
    await expect(graph.resume(checkpoint, { "0:a": { ok: true } })).rejects.toMatchObject({ code: "GraphNodeFailed", details: { node: "a" } });
  });

  it("resume rejects foreign or stale checkpoints", async () => {
    const graph = refundGraph();
    const { checkpoint } = await suspended(graph);
    const answers = { "1:approve": { ok: true } };
    const variants: GraphCheckpoint[] = [
      { ...checkpoint, graphId: "other" },
      { ...checkpoint, version: 2 as 1 },
      { ...checkpoint, pending: { ...checkpoint.pending, nodes: ["ghost"] } },
      { ...checkpoint, pending: { ...checkpoint.pending, suspended: [{ ...checkpoint.pending.suspended[0]!, interruption: { id: "refund:approve", version: 9 } }] } },
    ];
    for (const variant of variants)
      await expect(graph.resume(variant, answers)).rejects.toEqual(code("GraphInvalidResume"));
  });

  it("maxSteps counts across resume", async () => {
    const graph = new Graph({ id: "g", state: { approved: last<boolean>() } })
      .node("a", () => ({})).node("b", () => ({}))
      .node("approve", (_s, ctx) => ctx.suspend(approval, {}))
      .node("c", () => ({}))
      .edge("a", "b").edge("b", "approve").edge("approve", "c").edge("c", END)
      .interruption(approval).start("a");
    const { checkpoint } = (await graph.run({})) as SuspendedResult<any>;
    expect(checkpoint.step).toBe(2);
    await expect(graph.resume(checkpoint, { "2:approve": { ok: true } }, { maxSteps: 3 })).rejects.toEqual(code("GraphStepLimit"));
  });

  it("suspend payload must be JSON", async () => {
    const graph = new Graph({ id: "g", state: { approved: last<boolean>() } })
      .node("a", (_s, ctx) => ctx.suspend(approval, { when: new Date() } as never)).edge("a", END).interruption(approval).start("a");
    await expect(graph.run({})).rejects.toEqual(code("GraphInvalidUpdate"));
  });

  it("suspending with an unregistered interruption is GraphInvalid", async () => {
    const graph = new Graph({ id: "g", state: { approved: last<boolean>() } })
      .node("a", (_s, ctx) => ctx.suspend(approval, {})).edge("a", END).start("a");
    await expect(graph.run({})).rejects.toEqual(code("GraphInvalid"));
  });

  it("resumeStream emits node.end for resolved nodes then step.end", async () => {
    const graph = refundGraph();
    const { checkpoint } = await suspended(graph);
    const types: string[] = [];
    for await (const event of graph.resumeStream(checkpoint, { "1:approve": { ok: true } }))
      types.push(event.type + (event.type === "node.end" ? ":" + event.node : ""));
    expect(types).toEqual(["node.end:approve", "step.end", "step.start", "node.end:refund", "step.end", "graph.completed"]);
  });

  it("a resolution that is not an object fails with GraphInvalidUpdate, as on a run", async () => {
    const bad = defineNodeInterruption({ id: "bad", version: 1, response: { jsonSchema: {}, parse: (value) => value }, resolve: () => 42 as never });
    const graph = new Graph({ id: "g", state: { n: last<number>() } })
      .node("a", (_s, ctx) => ctx.suspend(bad, null)).edge("a", END).interruption(bad).start("a");
    const { checkpoint } = (await graph.run({})) as SuspendedResult<any>;
    await expect(graph.resume(checkpoint, { "0:a": 1 })).rejects.toMatchObject({ code: "GraphInvalidUpdate", details: { node: "a" } });
  });

  it("a field set to undefined beside a suspended node is not a write on resume either", async () => {
    const graph = new Graph({ id: "g", state: { approved: last<boolean>(), n: last<number>() } })
      .node("clear", () => ({ n: undefined })).node("approve", (_s, ctx) => ctx.suspend(approval, {}))
      .edge("clear", END).edge("approve", END).interruption(approval).start(["clear", "approve"]);
    const { checkpoint } = (await graph.run({ n: 1 })) as SuspendedResult<any>;
    const resumed = await graph.resume(checkpoint, { "0:approve": { ok: true } });
    expect(resumed.state).toEqual({ approved: true, n: 1 });
  });
});
