import { z } from "zod";
import { describe, expect, it } from "vitest";
import { defineNodeInterruption, END, Graph, last, MemoryGraphStore, resumeGraph, runGraph, type SuspendedResult } from "../src/index.js";

const approval = defineNodeInterruption({
  id: "approve",
  version: 1,
  responseSchema: z.object({ ok: z.boolean() }),
  resolve: (answer) => ({ approved: answer.ok }),
});
const contextSchema = z.object({ tenantId: z.string(), region: z.string().default("eu") });
const state = { seen: last(z.string().optional()), approved: last(z.boolean().optional()) };
const code = (value: string) => expect.objectContaining({ code: value });
const collect = async <T>(events: AsyncIterable<T>) => {
  const out: T[] = [];
  for await (const event of events) out.push(event);
  return out;
};

const tenantGraph = (ran = { count: 0 }) => new Graph({ id: "tenant", state, contextSchema })
  .node("read", (_s, ctx) => { ran.count++; return { seen: `${ctx.context.tenantId}@${ctx.context.region}` }; })
  .edge("read", END).start("read");
const approvalGraph = () => new Graph({ id: "approval", state, contextSchema })
  .node("ask", (_s, ctx) => ctx.suspend(approval))
  .node("done", (_s, ctx) => ({ seen: ctx.context.tenantId }))
  .edge("ask", "done").edge("done", END).interruption(approval).start("ask");
const yes = { interrupt: { id: "0:ask", definitionId: "approve" as const }, value: { ok: true } };

describe("run context", () => {
  it("gives nodes the parsed context", async () => {
    const result = await tenantGraph().run({}, { context: { tenantId: "t1" } });
    expect(result.state.seen).toBe("t1@eu");
  });

  it("is null in nodes of a graph without a contextSchema", async () => {
    let seen: unknown = "unset";
    await new Graph({ id: "plain", state }).node("a", (_s, ctx) => { seen = ctx.context; }).edge("a", END).start("a").run({});
    expect(seen).toBeNull();
  });

  it("rejects a bad context as InvalidData before any node runs", async () => {
    const ran = { count: 0 };
    await expect(tenantGraph(ran).run({}, { context: { tenantId: 1 } as never }))
      .rejects.toMatchObject({ code: "InvalidData", details: { target: "context", issues: ["tenantId: expected string"] } });
    expect(() => tenantGraph(ran).stream({}, { context: {} as never })).toThrow(expect.objectContaining({ code: "InvalidData" }));
    expect(ran.count).toBe(0);
  });

  it("rejects a context whose schema output is not an object", () => {
    const graph = new Graph({ id: "scalar", state, contextSchema: z.string() }).node("a", () => {}).edge("a", END).start("a");
    expect(() => graph.stream({}, { context: "t1" })).toThrow(expect.objectContaining({ code: "InvalidData", details: expect.objectContaining({ target: "context" }) }));
  });

  it("rejects a context without a contextSchema as InvalidConfiguration", () => {
    const graph = new Graph({ id: "plain", state }).node("a", () => {}).edge("a", END).start("a");
    expect(() => graph.stream({}, { context: { tenantId: "t1" } as never })).toThrow(expect.objectContaining({ code: "InvalidConfiguration" }));
  });

  it("rejects a contextSchema that is not a Zod schema", () => {
    expect(() => new Graph({ id: "bad", state, contextSchema: { parse: () => ({}) } as never })).toThrow(expect.objectContaining({ code: "InvalidConfiguration" }));
  });

  it("describes the context input schema, and null without one", () => {
    expect(tenantGraph().describe().contextJsonSchema).toEqual(z.toJSONSchema(contextSchema, { io: "input" }));
    expect(new Graph({ id: "plain", state }).describe().contextJsonSchema).toBeNull();
  });

  it("stores the context in the checkpoint and resumes with it", async () => {
    const graph = approvalGraph();
    const { checkpoint } = (await graph.run({}, { context: { tenantId: "t1" } })) as SuspendedResult<any>;
    expect(checkpoint.context).toEqual({ tenantId: "t1", region: "eu" });
    expect((await graph.resume(checkpoint, [yes])).state.seen).toBe("t1");
  });

  it("a resume with a new context uses the new one, parsed", async () => {
    const graph = approvalGraph();
    const { checkpoint } = (await graph.run({}, { context: { tenantId: "t1" } })) as SuspendedResult<any>;
    expect((await graph.resume(checkpoint, [yes], { context: { tenantId: "t2" } })).state.seen).toBe("t2");
    expect(() => graph.resumeStream(checkpoint, [yes], { context: { tenantId: 2 } as never }))
      .toThrow(expect.objectContaining({ code: "InvalidData", details: expect.objectContaining({ target: "context" }) }));
  });

  it("a checkpoint without a valid context is ResumeIncompatible", async () => {
    const graph = approvalGraph();
    const { checkpoint } = (await graph.run({}, { context: { tenantId: "t1" } })) as SuspendedResult<any>;
    const { context: _context, ...withoutContext } = checkpoint;
    for (const broken of [withoutContext, { ...checkpoint, context: ["t1"] }])
      await expect(graph.resume(broken as never, [yes])).rejects.toEqual(code("ResumeIncompatible"));
  });

  it("runGraph stores the parsed context and resumeGraph rejects a bad one before claiming", async () => {
    const store = new MemoryGraphStore();
    const graph = approvalGraph();
    const events = await collect(runGraph(store, graph, {}, { context: { tenantId: "t1" } }));
    const runId = (events[0] as { runId: string }).runId;
    const run = (await store.get("approval", runId))!;
    expect(run.context).toEqual({ tenantId: "t1", region: "eu" });
    await expect(collect(resumeGraph(store, graph, runId, [yes], { context: { tenantId: 1 } }))).rejects.toEqual(code("InvalidData"));
    expect((await store.get("approval", runId))!).toMatchObject({ status: "suspended", version: run.version });
    await collect(resumeGraph(store, graph, runId, [yes]));
    expect((await store.get("approval", runId))!.state).toMatchObject({ seen: "t1" });
  });
});
