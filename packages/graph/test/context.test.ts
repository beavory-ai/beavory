import { z } from "zod";
import { describe, expect, it } from "vitest";
import { defineNodeInterruption, END, Graph, last, type GraphStore } from "../src/index.js";
import { MemoryGraphStore } from "../src/memory-store.js";
import { stored } from "./stored.js";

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
/** Suspends at "ask", then again at "again" when `twice`; "done" reads the context. */
const twiceGraph = () => new Graph({ id: "approval", state, contextSchema })
  .node("ask", (_s, ctx) => ctx.suspend(approval))
  .node("again", (_s, ctx) => ctx.suspend(approval))
  .node("done", (_s, ctx) => ({ seen: ctx.context.tenantId }))
  .edge("ask", "again").edge("again", "done").edge("done", END).interruption(approval).start("ask");
/** The same graph id without a contextSchema. */
const plainGraph = () => new Graph({ id: "approval", state })
  .node("ask", (_s, ctx) => ctx.suspend(approval))
  .node("done", () => ({ seen: "none" }))
  .edge("ask", "done").edge("done", END).interruption(approval).start("ask");
const answer = (id: string) => ({ interrupt: { id, definitionId: "approve" as const }, value: { ok: true } });
const yes = answer("0:ask");
const checkpointOf = async (graph: ReturnType<typeof approvalGraph>) => {
  const result = await graph.run({}, { context: { tenantId: "t1" } });
  if (result.status !== "suspended" || !result.checkpoint) throw new Error("expected a suspended run");
  return result.checkpoint;
};
const storedRun = async (store: GraphStore, events: AsyncIterable<unknown>) => {
  const [started] = await collect(events);
  return (await store.get("approval", (started as { runId: string }).runId))!;
};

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
    const graph = new Graph({ id: "scalar", state, contextSchema: z.string() }).node("a", () => { }).edge("a", END).start("a");
    expect(() => graph.stream({}, { context: "t1" })).toThrow(expect.objectContaining({ code: "InvalidData", details: expect.objectContaining({ target: "context" }) }));
  });

  it("rejects a context without a contextSchema as InvalidConfiguration", () => {
    const graph = new Graph({ id: "plain", state }).node("a", () => { }).edge("a", END).start("a");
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
    const checkpoint = await checkpointOf(graph);
    expect(checkpoint.context).toEqual({ tenantId: "t1", region: "eu" });
    expect((await graph.run({ resume: { checkpoint, answers: [yes] } })).state.seen).toBe("t1");
  });

  it("a resume with a new context uses the new one, parsed", async () => {
    const graph = approvalGraph();
    const checkpoint = await checkpointOf(graph);
    expect((await graph.run({ resume: { checkpoint, answers: [yes] } }, { context: { tenantId: "t2" } })).state.seen).toBe("t2");
    expect(() => graph.stream({ resume: { checkpoint, answers: [yes] } }, { context: { tenantId: 2 } as never }))
      .toThrow(expect.objectContaining({ code: "InvalidData", details: expect.objectContaining({ target: "context" }) }));
  });

  it("a checkpoint without a valid context is ResumeIncompatible", async () => {
    const graph = approvalGraph();
    const checkpoint = await checkpointOf(graph);
    const { context: _context, ...withoutContext } = checkpoint;
    for (const broken of [withoutContext, { ...checkpoint, context: ["t1"] }])
      await expect(graph.run({ resume: { checkpoint: broken as never, answers: [yes] } })).rejects.toEqual(code("ResumeIncompatible"));
  });

  it("a stored run keeps the parsed context, and a resume with a bad one rejects before claiming", async () => {
    const store = new MemoryGraphStore();
    const graph = approvalGraph();
    const events = await collect(stored(graph, store).stream({}, { context: { tenantId: "t1" } }));
    const runId = (events[0] as { runId: string }).runId;
    const run = (await store.get("approval", runId))!;
    expect(run.context).toEqual({ tenantId: "t1", region: "eu" });
    await expect(collect(stored(graph, store).stream({ resume: { runId, answers: [yes] } }, { context: { tenantId: 1 } as never }))).rejects.toEqual(code("InvalidData"));
    expect((await store.get("approval", runId))!).toMatchObject({ status: "suspended", version: run.version });
    await collect(stored(graph, store).stream({ resume: { runId, answers: [yes] } }));
    expect((await store.get("approval", runId))!).toMatchObject({ status: "completed", context: { tenantId: "t1", region: "eu" }, state: { seen: "t1" } });
  });

  it("a resume with a new context stores it on the run, when it completes and when it suspends again", async () => {
    const store = new MemoryGraphStore();
    const completed = await storedRun(store, stored(approvalGraph(), store).stream({}, { context: { tenantId: "t1" } }));
    await collect(stored(approvalGraph(), store).stream({ resume: { runId: completed.runId, answers: [yes] } }, { context: { tenantId: "t2" } }));
    expect((await store.get("approval", completed.runId))!).toMatchObject({ status: "completed", context: { tenantId: "t2", region: "eu" }, state: { seen: "t2" } });

    const graph = twiceGraph();
    const { runId } = await storedRun(store, stored(graph, store).stream({}, { context: { tenantId: "t1" } }));
    await collect(stored(graph, store).stream({ resume: { runId, answers: [yes] } }, { context: { tenantId: "t2", region: "us" } }));
    const again = (await store.get("approval", runId))!;
    expect(again).toMatchObject({ status: "suspended", context: { tenantId: "t2", region: "us" }, checkpoint: { context: { tenantId: "t2", region: "us" } } });
    await collect(stored(graph, store).stream({ resume: { runId, answers: [answer("1:again")] } }));
    expect((await store.get("approval", runId))!).toMatchObject({ status: "completed", context: { tenantId: "t2", region: "us" }, state: { seen: "t2" } });
  });

  it("a stored run whose context no longer fits the graph is ResumeIncompatible before it is claimed", async () => {
    const store = new MemoryGraphStore();
    // Suspended without a context; the graph then gained a contextSchema.
    const withoutContext = await storedRun(store, stored(plainGraph(), store).stream({}));
    await expect(collect(stored(approvalGraph(), store).stream({ resume: { runId: withoutContext.runId, answers: [yes] } }))).rejects.toEqual(code("ResumeIncompatible"));
    expect(await store.get("approval", withoutContext.runId)).toEqual(withoutContext);
    // A new context makes it resumable.
    await collect(stored(approvalGraph(), store).stream({ resume: { runId: withoutContext.runId, answers: [yes] } }, { context: { tenantId: "t3" } }));
    expect((await store.get("approval", withoutContext.runId))!).toMatchObject({ status: "completed", context: { tenantId: "t3", region: "eu" } });
    // Suspended with a context; the graph then lost its contextSchema.
    const withContext = await storedRun(store, stored(approvalGraph(), store).stream({}, { context: { tenantId: "t1" } }));
    await expect(collect(stored(plainGraph(), store).stream({ resume: { runId: withContext.runId, answers: [yes] } }))).rejects.toEqual(code("ResumeIncompatible"));
    expect(await store.get("approval", withContext.runId)).toEqual(withContext);
  });
});
