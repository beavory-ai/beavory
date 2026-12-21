import { z } from "zod";
import { describe, expect, it, vi } from "vitest";
import {
  append, defineNodeInterruption, END, Graph, last, MemoryGraphStore, resumeGraph, runGraph, type GraphRunnerEvent,
} from "../src/index.js";

const approval = defineNodeInterruption({
  id: "approve",
  version: 1,
  responseSchema: z.object({ ok: z.boolean() }),
  resolve: (answer) => ({ approved: answer.ok }),
});
const code = (value: string) => expect.objectContaining({ code: value });
const collect = async <T>(events: AsyncIterable<T>) => {
  const out: T[] = [];
  for await (const event of events) out.push(event);
  return out;
};
const linear = () => new Graph({ id: "linear", state: { log: append(z.string()), note: last(z.string().optional()) } })
  .node("a", () => ({ log: "a" })).node("b", () => ({ log: "b" })).edge("a", "b").edge("b", END).start("a");
const approvalGraph = () => new Graph({ id: "approval", state: { approved: last(z.boolean().optional()), log: append(z.string()) } })
  .node("ask", (_s, ctx) => ctx.suspend(approval))
  .node("done", (s) => ({ log: s.approved ? "yes" : "no" }))
  .edge("ask", "done").edge("done", END).interruption(approval).start("ask");
const runIdOf = (events: readonly GraphRunnerEvent<any>[]) => (events[0] as { runId: string }).runId;

describe("store-backed runner", () => {
  it("starts with graph.started carrying graphId, runId and startedAt", async () => {
    const store = new MemoryGraphStore();
    const events = await collect(runGraph(store, linear(), {}));
    expect(events[0]).toEqual({ type: "graph.started", graphId: "linear", runId: expect.any(String), startedAt: expect.any(String) });
    expect((events[0] as { startedAt: string }).startedAt).toBe((await store.get("linear", runIdOf(events)))!.createdAt);
    expect(events.at(-1)!.type).toBe("graph.completed");
  });

  it("runGraph stores steps and the completed outcome", async () => {
    const store = new MemoryGraphStore();
    const runId = runIdOf(await collect(runGraph(store, linear(), {}, { scope: { userId: "u1" } })));
    expect(await store.get("linear", runId)).toMatchObject({ status: "completed", state: { log: ["a", "b"] }, scope: { userId: "u1" }, input: {} });
    expect((await store.steps("linear", runId)).items.map((step) => step.nodes)).toEqual([["a"], ["b"]]);
  });

  it("suspend then resumeGraph completes the same run", async () => {
    const store = new MemoryGraphStore();
    const graph = approvalGraph();
    const runId = runIdOf(await collect(runGraph(store, graph, {})));
    const suspended = (await store.get("approval", runId))!;
    expect(suspended).toMatchObject({ status: "suspended", interrupts: [{ id: "0:ask" }] });
    const events = await collect(resumeGraph(store, graph, runId, [{ interrupt: { id: "0:ask" }, value: { ok: true } }]));
    // A resumed run keeps the start time of the run it continues.
    expect(events[0]).toEqual({ type: "graph.started", graphId: "approval", runId, startedAt: suspended.createdAt });
    const done = (await store.get("approval", runId))!;
    expect(done).toMatchObject({ status: "completed", state: { approved: true, log: ["yes"] } });
    expect(done.version).toBeGreaterThan(suspended.version);
  });

  it("bad answer keeps the run suspended", async () => {
    const store = new MemoryGraphStore();
    const graph = approvalGraph();
    const runId = runIdOf(await collect(runGraph(store, graph, {})));
    await expect(collect(resumeGraph(store, graph, runId, [{ interrupt: { id: "0:ask" }, value: { ok: "yes" } }]))).rejects.toMatchObject({ code: "InvalidData", details: { target: "response" } });
    expect((await store.get("approval", runId))!.status).toBe("suspended");
    await collect(resumeGraph(store, graph, runId, [{ interrupt: { id: "0:ask" }, value: { ok: false } }]));
    expect((await store.get("approval", runId))!.state).toMatchObject({ log: ["no"] });
  });

  it("second resume of the same run conflicts", async () => {
    const store = new MemoryGraphStore();
    const graph = approvalGraph();
    const runId = runIdOf(await collect(runGraph(store, graph, {})));
    const answers = [{ interrupt: { id: "0:ask" }, value: { ok: true } }];
    const results = await Promise.allSettled([
      collect(resumeGraph(store, graph, runId, answers)),
      collect(resumeGraph(store, graph, runId, answers)),
    ]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(results.find((result) => result.status === "rejected")).toMatchObject({ reason: code("GraphRunConflict") });
  });

  it("resuming a run that is not suspended conflicts", async () => {
    const store = new MemoryGraphStore();
    const runId = runIdOf(await collect(runGraph(store, linear(), {})));
    await expect(collect(resumeGraph(store, linear(), runId, []))).rejects.toEqual(code("GraphRunConflict"));
  });

  it("node failure finishes failed and yields graph.failed without throwing", async () => {
    const store = new MemoryGraphStore();
    const graph = new Graph({ id: "boom", state: { v: last(z.number().optional()) } })
      .node("a", () => { throw new Error("boom"); }).edge("a", END).start("a");
    const events = await collect(runGraph(store, graph, {}));
    expect(events.at(-1)).toEqual({ type: "graph.failed", error: expect.objectContaining({ code: "GraphNodeFailed" }) });
    expect(await store.get("boom", runIdOf(events))).toMatchObject({ status: "failed", error: { code: "GraphNodeFailed" } });
  });

  it("caller abort finishes cancelled and rethrows", async () => {
    const store = new MemoryGraphStore();
    const controller = new AbortController();
    const reason = new Error("stop");
    const graph = new Graph({ id: "slow", state: { v: last(z.number().optional()) } })
      .node("a", async (_s, ctx) => {
        setTimeout(() => controller.abort(reason), 0);
        await new Promise((done) => ctx.signal.addEventListener("abort", done));
      })
      .edge("a", END).start("a");
    const seen: GraphRunnerEvent<any>[] = [];
    const run = (async () => { for await (const event of runGraph(store, graph, {}, { signal: controller.signal })) seen.push(event); })();
    await expect(run).rejects.toBe(reason);
    expect(await store.get("slow", runIdOf(seen))).toMatchObject({ status: "cancelled" });
  });

  it("an already-aborted resume cancels without resolving the interruption", async () => {
    const resolve = vi.fn(approval.resolve);
    const interrupt = defineNodeInterruption({ ...approval, resolve });
    const graph = new Graph({ id: "approval", state: { approved: last(z.boolean().optional()) } })
      .node("ask", (_s, ctx) => ctx.suspend(interrupt)).edge("ask", END).interruption(interrupt).start("ask");
    const store = new MemoryGraphStore();
    const runId = runIdOf(await collect(runGraph(store, graph, {})));
    const reason = new Error("stop");
    await expect(collect(resumeGraph(store, graph, runId, [{ interrupt: { id: "0:ask" }, value: { ok: true } }], { signal: AbortSignal.abort(reason) })))
      .rejects.toBe(reason);
    expect(resolve).not.toHaveBeenCalled();
    expect(await store.get(graph.id, runId)).toMatchObject({ status: "cancelled" });
  });

  it.each(["step.start", "step.end"] as const)("caller abort at %s stops further graph work", async (boundary) => {
    const node = vi.fn(() => ({}));
    const route = vi.fn((): typeof END => END);
    const graph = new Graph({ id: "g", state: {} }).node("a", node).edge("a", route, [END]).start("a");
    const store = new MemoryGraphStore();
    const controller = new AbortController();
    const reason = new Error("stop");
    const runId = "cancelled";
    const run = async () => {
      for await (const event of runGraph(store, graph, {}, { runId, signal: controller.signal })) {
        if (event.type === boundary) controller.abort(reason);
      }
    };
    await expect(run()).rejects.toBe(reason);
    expect(node).toHaveBeenCalledTimes(boundary === "step.start" ? 0 : 1);
    expect(route).not.toHaveBeenCalled();
    expect(await store.get(graph.id, runId)).toMatchObject({ status: "cancelled" });
  });

  it("a consumer that stops reading finishes the run cancelled", async () => {
    const store = new MemoryGraphStore();
    let runId = "";
    for await (const event of runGraph(store, linear(), {})) {
      if (event.type === "graph.started") runId = event.runId;
      if (event.type === "step.end") break;
    }
    expect(await store.get("linear", runId)).toMatchObject({ status: "cancelled", error: { message: "Run stopped by its consumer" } });
  });

  it("a consumer that stops right after graph.started does not leave the run running", async () => {
    const store = new MemoryGraphStore();
    const graph = approvalGraph();
    let runId = "";
    for await (const event of runGraph(store, linear(), {})) { if (event.type === "graph.started") { runId = event.runId; break; } }
    expect((await store.get("linear", runId))!.status).toBe("cancelled");
    const suspendedId = runIdOf(await collect(runGraph(store, graph, {})));
    for await (const event of resumeGraph(store, graph, suspendedId, [{ interrupt: { id: "0:ask" }, value: { ok: true } }])) if (event.type === "graph.started") break;
    expect((await store.get("approval", suspendedId))!.status).toBe("cancelled");
  });

  it("an outcome the store cannot save is stored as failed instead of left running", async () => {
    // For example a final state or checkpoint larger than the database accepts.
    class LimitedStore extends MemoryGraphStore {
      override async finish(...args: Parameters<MemoryGraphStore["finish"]>): ReturnType<MemoryGraphStore["finish"]> {
        if (args[3].status !== "failed") throw new Error("document too large");
        return super.finish(...args);
      }
    }
    const store = new LimitedStore();
    const events = await collect(runGraph(store, linear(), {}));
    expect(events.at(-1)).toEqual({ type: "graph.failed", error: expect.objectContaining({ message: "document too large" }) });
    expect(events.map((event) => event.type)).not.toContain("graph.completed");
    const [run] = (await store.list({ graphId: "linear" })).items;
    expect(run).toMatchObject({ status: "failed", error: { message: "document too large" } });
  });

  it("a store that cannot save any outcome rethrows its error", async () => {
    class DownStore extends MemoryGraphStore {
      override async finish(): ReturnType<MemoryGraphStore["finish"]> { throw new Error("connection lost"); }
    }
    await expect(collect(runGraph(new DownStore(), linear(), {}))).rejects.toThrow("connection lost");
  });

  it("an invalid graph or maxSteps creates no run", async () => {
    const store = new MemoryGraphStore();
    await expect(collect(runGraph(store, linear(), {}, { maxSteps: 0 }))).rejects.toEqual(code("GraphInvalid"));
    const unstarted = new Graph({ id: "linear", state: { v: last(z.number().optional()) } }).node("a", () => ({})).edge("a", END);
    await expect(collect(runGraph(store, unstarted, {}))).rejects.toEqual(code("GraphInvalid"));
    expect((await store.list({ graphId: "linear" })).items).toEqual([]);
  });

  it("a resume rejected before it starts keeps the run suspended", async () => {
    const store = new MemoryGraphStore();
    const graph = approvalGraph();
    const runId = runIdOf(await collect(runGraph(store, graph, {})));
    await expect(collect(resumeGraph(store, graph, runId, [{ interrupt: { id: "0:ask" }, value: { ok: true } }], { maxSteps: 0 }))).rejects.toEqual(code("GraphInvalid"));
    expect(await store.get("approval", runId)).toMatchObject({ status: "suspended", checkpoint: expect.any(Object) });
  });

  it("rejects a pending step at maxSteps before claiming the run", async () => {
    const resolve = vi.fn(approval.resolve);
    const interrupt = defineNodeInterruption({ ...approval, resolve });
    const graph = new Graph({ id: "approval", state: { approved: last(z.boolean().optional()) } })
      .node("first", () => ({})).node("ask", (_s, ctx) => ctx.suspend(interrupt))
      .edge("first", "ask").edge("ask", END).interruption(interrupt).start("first");
    const store = new MemoryGraphStore();
    const runId = runIdOf(await collect(runGraph(store, graph, {})));
    const suspended = await store.get(graph.id, runId);
    const answers = [{ interrupt: { id: "1:ask", definitionId: "approve" as const }, value: { ok: true } }];
    await expect(collect(resumeGraph(store, graph, runId, answers, { maxSteps: 1 }))).rejects.toEqual(code("GraphStepLimit"));
    await expect(graph.resume(suspended!.checkpoint!, answers, { maxSteps: 1 })).rejects.toEqual(code("GraphStepLimit"));
    expect(resolve).not.toHaveBeenCalled();
    expect(await store.get(graph.id, runId)).toEqual(suspended);
  });

  it("answers are parsed once per resume", async () => {
    let parses = 0;
    const counted = defineNodeInterruption({ ...approval, responseSchema: approval.responseSchema.transform((value) => { parses++; return value; }) });
    const graph = new Graph({ id: "counted", state: { approved: last(z.boolean().optional()) } })
      .node("ask", (_s, ctx) => ctx.suspend(counted)).edge("ask", END).interruption(counted).start("ask");
    const store = new MemoryGraphStore();
    const runId = runIdOf(await collect(runGraph(store, graph, {})));
    await collect(resumeGraph(store, graph, runId, [{ interrupt: { id: "0:ask" }, value: { ok: true } }]));
    expect(parses).toBe(1);
  });

  it("a stored failure keeps its cause and not the step log", async () => {
    const store = new MemoryGraphStore();
    const graph = new Graph({ id: "db", state: { v: last(z.number().optional()) } })
      .node("a", () => ({ v: 1 })).node("b", () => { throw new Error("db down"); })
      .edge("a", "b").edge("b", END).start("a");
    const events = await collect(runGraph(store, graph, {}));
    const failed = events.at(-1) as { type: "graph.failed"; error: { details: Record<string, unknown> } };
    expect(failed.error.details).toMatchObject({ node: "b", step: 1, cause: { message: "db down" } });
    expect(failed.error.details.steps).toBeUndefined();
    expect(failed.error.details.state).toBeUndefined();
    expect((await store.get("db", runIdOf(events)))!.error).toEqual(failed.error);
  });

  it("keeps the failure that cancelled its sibling in the stored error", async () => {
    const store = new MemoryGraphStore();
    const graph = new Graph({ id: "g", state: {} })
      .node("waiting", (_s, ctx) => new Promise<never>((_resolve, reject) => {
        ctx.signal.addEventListener("abort", () => reject(new Error("cancelled by sibling")), { once: true });
      }))
      .node("failing", () => { throw new Error("original failure"); })
      .edge("waiting", END).edge("failing", END).start(["waiting", "failing"]);
    const events = await collect(runGraph(store, graph, {}));
    const run = await store.get(graph.id, runIdOf(events));
    expect(run?.error).toMatchObject({ code: "GraphNodeFailed", details: { node: "failing", cause: { message: "original failure" } } });
  });

  it("a non-JSON update fails the stored run with InvalidData", async () => {
    const store = new MemoryGraphStore();
    const graph = new Graph({ id: "dates", state: { at: last(z.unknown().optional()) } })
      .node("a", () => ({ at: new Date() })).edge("a", END).start("a");
    const events = await collect(runGraph(store, graph, {}));
    expect(events.at(-1)).toMatchObject({ type: "graph.failed", error: { code: "InvalidData", details: { target: "update", node: "a" } } });
  });

  it("invalid input creates no run", async () => {
    const store = new MemoryGraphStore();
    await expect(collect(runGraph(store, linear(), { ghost: 1 }))).rejects.toMatchObject({ code: "InvalidData", details: { target: "input" } });
    expect((await store.list({ graphId: "linear" })).items).toEqual([]);
  });

  it("resume of a run in another scope is GraphRunNotFound", async () => {
    const store = new MemoryGraphStore();
    const graph = approvalGraph();
    const runId = runIdOf(await collect(runGraph(store, graph, {}, { scope: { userId: "u1" } })));
    await expect(collect(resumeGraph(store, graph, runId, [{ interrupt: { id: "0:ask" }, value: { ok: true } }], { scope: { userId: "u2" } })))
      .rejects.toEqual(code("GraphRunNotFound"));
  });
});
