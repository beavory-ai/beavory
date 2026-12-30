import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { DEFAULT_CANCEL_REASON } from "@beavory/core";
import { append, END, Graph, GRAPH_ERROR_CODE, GRAPH_STOP_REASON, last, reduce } from "../src/index.js";
import { MemoryGraphStore } from "../src/memory-store.js";
import { stored } from "./stored.js";
import { outcomeError } from "../src/engine.js";

const deferred = <T = void>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
};
const collect = async <T>(events: AsyncIterable<T>) => {
  const out: T[] = [];
  for await (const event of events) out.push(event);
  return out;
};
const sum = (a: number, b: number) => a + b;
const tick = () => new Promise((done) => setTimeout(done, 1));
const code = (value: string) => expect.objectContaining({ code: value });
const failed = (error: Record<string, unknown>) => expect.objectContaining({ status: "failed", error: expect.objectContaining(error) });
/** The nodes and merged state of each step, from the stream. */
const stepsOf = async (events: AsyncIterable<{ type: string; nodes?: string[]; state?: unknown }>) => {
  const steps: { nodes?: string[]; state?: unknown }[] = [];
  for await (const event of events) {
    if (event.type === "step.start") steps.push({ nodes: event.nodes });
    if (event.type === "step.end") steps.at(-1)!.state = event.state;
  }
  return steps;
};

describe("superstep engine", () => {
  it("sequential nodes merge state", async () => {
    const graph = new Graph({ id: "g", state: { log: append(z.string()) } })
      .node("a", () => ({ log: "a" })).node("b", () => ({ log: "b" }))
      .edge("a", "b").edge("b", END).start("a");
    const result = await graph.run({});
    expect(result.status).toBe("completed");
    expect(result.state.log).toEqual(["a", "b"]);
    expect((await stepsOf(graph.stream({}))).map((step) => step.nodes)).toEqual([["a"], ["b"]]);
  });

  it("conditional edge routes on merged state", async () => {
    const graph = new Graph({ id: "g", state: { n: last(z.number().optional()), path: last(z.string().optional()) } })
      .node("a", (s) => ({ n: s.n! * 2 })).node("big", () => ({ path: "big" })).node("small", () => ({ path: "small" }))
      .edge("a", (s) => (s.n! > 5 ? "big" : "small"), ["big", "small"])
      .edge("big", END).edge("small", END).start("a");
    expect((await graph.run({ n: 3 })).state.path).toBe("big");
    expect((await graph.run({ n: 1 })).state.path).toBe("small");
  });

  it("fan-out runs branches in the same step", async () => {
    const b = deferred(), c = deferred();
    const graph = new Graph({ id: "g", state: { log: append(z.string()) } })
      .node("a", () => ({}))
      .node("b", async () => { b.resolve(); await c.promise; return { log: "b" }; })
      .node("c", async () => { c.resolve(); await b.promise; return { log: "c" }; })
      .edge("a", ["b", "c"]).edge("b", END).edge("c", END).start("a");
    expect((await stepsOf(graph.stream({})))[1]!.nodes).toEqual(["b", "c"]);
  });

  it("join waits for branches of different lengths", async () => {
    let runs = 0;
    const graph = new Graph({ id: "g", state: { log: append(z.string()) } })
      .node("a", () => ({})).node("b", () => ({})).node("b2", () => ({})).node("c", () => ({}))
      .node("d", () => { runs++; return { log: "d" }; })
      .edge("a", ["b", "c"]).edge("b", "b2").edge(["b2", "c"], "d").edge("d", END).start("a");
    const steps = await stepsOf(graph.stream({}));
    expect(runs).toBe(1);
    expect(steps.findIndex((step) => step.nodes?.includes("d"))).toBe(3);
  });

  it("join resets after firing in a loop", async () => {
    const graph = new Graph({ id: "g", state: { round: reduce(z.number(), sum, 0), joined: append(z.number()) } })
      .node("a", () => ({})).node("x", () => ({})).node("y", () => ({}))
      .node("j", (s) => ({ round: 1, joined: s.round }))
      .edge("a", ["x", "y"]).edge(["x", "y"], "j")
      .edge("j", (s) => (s.round < 2 ? "a" : END), ["a", END]).start("a");
    expect((await graph.run({})).state.joined).toEqual([0, 1]);
  });

  it("loop re-runs a node and stops at END", async () => {
    const graph = new Graph({ id: "g", state: { c: reduce(z.number(), sum, 0) } })
      .node("a", () => ({ c: 1 })).edge("a", (s) => (s.c < 3 ? "a" : END), ["a", END]).start("a");
    expect((await graph.run({})).state.c).toBe(3);
    expect(await stepsOf(graph.stream({}))).toHaveLength(3);
  });

  it("parallel updates merge in definition order regardless of completion order", async () => {
    const cDone = deferred();
    const graph = new Graph({ id: "g", state: { log: append(z.string()) } })
      .node("b", async () => { await cDone.promise; return { log: "b" }; })
      .node("c", () => { setTimeout(cDone.resolve, 0); return { log: "c" }; })
      .edge("b", END).edge("c", END).start(["b", "c"]);
    expect((await graph.run({})).state.log).toEqual(["b", "c"]);
  });

  it("step log entries stay unchanged after later steps", async () => {
    const graph = new Graph({ id: "g", state: { log: append(z.string()) } })
      .node("a", () => ({ log: "a" })).node("b", () => ({ log: "b" }))
      .edge("a", "b").edge("b", END).start("a");
    expect((await stepsOf(graph.stream({})))[0]!.state).toEqual({ log: ["a"] });
  });

  it("a node cannot mutate the state it receives", async () => {
    const graph = new Graph({ id: "g", state: { log: append(z.string()) } })
      .node("a", (s) => { (s.log as string[]).push("x"); }).edge("a", END).start("a");
    expect(await graph.run({ log: ["start"] })).toEqual(failed({ code: "GraphNodeFailed", details: expect.objectContaining({ cause: expect.objectContaining({ message: expect.any(String) }) }) }));
  });

  it("maxSteps stops a runaway loop: stopped with reason GraphStepLimit and no error, as an Agent stops at MaxTurns", async () => {
    const graph = new Graph({ id: "g", state: { c: reduce(z.number(), sum, 0) } })
      .node("a", () => ({ c: 1 })).edge("a", "a").start("a");
    expect(await graph.run({}, { maxSteps: 3 })).toMatchObject({ status: "stopped", reason: "GraphStepLimit", state: { c: 3 }, error: null, endedAt: expect.any(String) });
    const store = new MemoryGraphStore();
    await stored(graph, store).run({}, { maxSteps: 3, runId: "r1" });
    expect(await store.get("g", "r1")).toMatchObject({ status: "stopped", reason: "GraphStepLimit", state: { c: 3 }, error: null, leaseExpiresAt: null });
    // A stop reason, as an Agent's MaxTurns, not an error code.
    expect(GRAPH_STOP_REASON).toEqual({ STEP_LIMIT: "GraphStepLimit" });
    expect(Object.values(GRAPH_ERROR_CODE)).not.toContain("GraphStepLimit");
  });

  it("a failing node aborts its siblings", async () => {
    const boom = new Error("boom");
    let seen = false;
    const graph = new Graph({ id: "g", state: { v: last(z.number().optional()) } })
      .node("b", async () => { await tick(); throw boom; })
      .node("c", async (_s, ctx) => {
        await new Promise((done) => ctx.signal.addEventListener("abort", done));
        seen = ctx.signal.aborted;
      })
      .edge("b", END).edge("c", END).start(["b", "c"]);
    expect(await graph.run({})).toMatchObject({ status: "failed", error: { code: "GraphNodeFailed", details: { node: "b", step: 0, cause: { message: "boom" } } } });
    expect(seen).toBe(true);
  });

  it("reports the first failure to settle", async () => {
    const graph = new Graph({ id: "g", state: { v: last(z.number().optional()) } })
      .node("b", async () => { await tick(); throw new Error("b"); })
      .node("c", () => { throw new Error("c"); })
      .edge("b", END).edge("c", END).start(["b", "c"]);
    expect(await graph.run({})).toMatchObject({ status: "failed", error: { code: "GraphNodeFailed", details: { node: "c" } } });
  });

  it("route function throwing is GraphNodeFailed with phase route", async () => {
    const graph = new Graph({ id: "g", state: { v: last(z.number().optional()) } })
      .node("a", () => ({})).edge("a", () => { throw new Error("route"); }, [END]).start("a");
    expect(await graph.run({})).toMatchObject({ status: "failed", error: { code: "GraphNodeFailed", details: { node: "a", phase: "route" } } });
  });

  it("route returning a name outside targets is GraphUnknownNode", async () => {
    const graph = new Graph({ id: "g", state: { v: last(z.number().optional()) } })
      .node("a", () => ({})).node("b", () => ({})).edge("b", END)
      .edge("a", (() => "b") as never, [END]).start("a");
    expect(await graph.run({})).toEqual(failed({ code: "GraphUnknownNode" }));
  });

  it("incomplete join at the end fails with GraphJoinIncomplete", async () => {
    const graph = new Graph({ id: "g", state: { v: last(z.number().optional()) } })
      .node("b", () => ({})).node("c", () => ({})).node("x", () => ({})).node("y", () => ({}))
      .edge(["b", "x"], "y").edge("c", END).edge("x", END).edge("y", END).start(["b", "c"]);
    expect(await graph.run({})).toEqual(failed({ code: "GraphJoinIncomplete" }));
  });

  it("validates the graph and the input before running", async () => {
    let ran = false;
    const graph = new Graph({ id: "g", state: { v: last(z.number().optional()) } }).node("a", () => { ran = true; }).edge("a", END);
    await expect(graph.run({})).rejects.toEqual(code("GraphInvalid"));
    graph.start("a");
    await expect(graph.run({ z: 1 } as never)).rejects.toMatchObject({ code: "InvalidData", details: { target: "input" } });
    expect(ran).toBe(false);
  });

  it("caller abort resolves cancelled with core's default reason for an Error reason, and no error", async () => {
    const controller = new AbortController();
    const started = deferred();
    const graph = new Graph({ id: "g", state: { v: last(z.number().optional()) } })
      .node("a", async (_s, ctx) => {
        started.resolve();
        await new Promise((done) => ctx.signal.addEventListener("abort", done));
      })
      .edge("a", END).start("a");
    const running = graph.run({}, { signal: controller.signal });
    await started.promise;
    const reason = new Error("stop");
    controller.abort(reason);
    expect(await running).toMatchObject({ status: "cancelled", reason: DEFAULT_CANCEL_REASON, error: null });
  });

  it("stream yields node.end in completion order and step.end after merge", async () => {
    const cDone = deferred();
    const graph = new Graph({ id: "g", state: { log: append(z.string()) } })
      .node("a", () => ({}))
      .node("b", async () => { await cDone.promise; return { log: "b" }; })
      .node("c", () => { setTimeout(cDone.resolve, 0); return { log: "c" }; })
      .edge("a", ["b", "c"]).edge("b", END).edge("c", END).start("a");
    const events = await collect(graph.stream({}));
    const shape = events.map((event) => event.type + (event.type === "node.end" ? ":" + event.node : ""));
    expect(shape).toEqual([
      "graph.started",
      "step.start", "node.end:a", "step.end",
      "step.start", "node.end:c", "node.end:b", "step.end",
      "graph.end",
    ]);
    const merged = events.filter((event) => event.type === "step.end").at(-1);
    expect(merged).toMatchObject({ state: { log: ["b", "c"] } });
  });

  it("progress forwards node.progress live and ignores calls after the node settled", async () => {
    let late: (() => void) | undefined;
    const graph = new Graph({ id: "g", state: { v: last(z.number().optional()) } })
      .node("a", (_s, ctx) => { ctx.progress("x"); late = () => ctx.progress("late"); return {}; })
      .node("b", async () => { late!(); return {}; })
      .edge("a", "b").edge("b", END).start("a");
    const events = await collect(graph.stream({}));
    const types = events.map((event) => event.type);
    expect(events.filter((event) => event.type === "node.progress")).toEqual([{ type: "node.progress", step: 0, node: "a", progress: "x" }]);
    expect(types.indexOf("node.progress")).toBeLessThan(types.indexOf("node.end"));
  });

  it("breaking out of stream only stops reading: the run goes on, and its signal still cancels it", async () => {
    const release = deferred();
    const ran = vi.fn(() => ({ v: 2 }));
    const graph = new Graph({ id: "g", state: { v: last(z.number().optional()) } })
      .node("a", async (_s, ctx) => { ctx.progress("started"); await release.promise; return { v: 1 }; })
      .node("b", ran).edge("a", "b").edge("b", END).start("a");
    const store = new MemoryGraphStore();
    for await (const event of stored(graph, store).stream({}, { runId: "r1" })) if (event.type === "node.progress") break;
    release.resolve();
    await vi.waitFor(async () => expect(await store.get("g", "r1")).toMatchObject({ status: "completed", state: { v: 2 } }));
    expect(ran).toHaveBeenCalledOnce();

    const controller = new AbortController();
    let aborted: unknown;
    const waits = new Graph({ id: "w", state: { v: last(z.number().optional()) } })
      .node("a", async (_s, ctx) => {
        ctx.progress("started");
        await new Promise((done) => ctx.signal.addEventListener("abort", done));
        aborted = ctx.signal.reason;
      })
      .edge("a", END).start("a");
    for await (const event of stored(waits, store).stream({}, { runId: "r2", signal: controller.signal })) if (event.type === "node.progress") break;
    expect(aborted).toBeUndefined();
    controller.abort("user left");
    await vi.waitFor(async () => expect(await store.get("w", "r2")).toMatchObject({ status: "cancelled", reason: "user left", error: null }));
    expect(aborted).toBe("user left");
  });

  it("a node returning a non-object update fails with InvalidData", async () => {
    const graph = new Graph({ id: "g", state: { n: last(z.number().optional()) } })
      .node("a", () => 42 as never).edge("a", END).start("a");
    expect(await graph.run({})).toMatchObject({ status: "failed", error: { code: "InvalidData", details: { target: "update", node: "a", step: 0 } } });
  });

  it("a field set to undefined is not a write", async () => {
    const graph = new Graph({ id: "g", state: { n: last(z.number().optional()) } })
      .node("a", () => ({ n: undefined })).node("b", () => ({ n: 2 }))
      .edge("a", END).edge("b", END).start(["a", "b"]);
    expect((await graph.run({ n: 1 })).state).toEqual({ n: 2 });
    const updates = (await collect(graph.stream({ n: 1 }))).flatMap((event) => event.type === "node.end" ? [[event.node, event.update]] : []);
    expect(Object.fromEntries(updates)).toEqual({ a: {}, b: { n: 2 } });
  });

  it("records a failure whose reads throw (a revoked Proxy) instead of throwing while reading it", async () => {
    const { proxy: revoked, revoke } = Proxy.revocable({}, {});
    revoke();
    expect(outcomeError(revoked)).toMatchObject({ name: "Error", code: "Error", message: "" });
    const graph = new Graph({ id: "g", state: { v: last(z.number().optional()) } })
      .node("b", () => { throw revoked; }).edge("b", END).start("b");
    expect(await graph.run({})).toMatchObject({ status: "failed", error: { code: "GraphNodeFailed", details: { cause: { message: "" } } } });
  });

  it("a throwing reducer fails with GraphNodeFailed in the merge phase and keeps the cause", async () => {
    const cause = new Error("reducer");
    const graph = new Graph({ id: "g", state: { v: reduce(z.number(), (): number => { throw cause; }, 0) } })
      .node("a", () => ({ v: 1 })).edge("a", END).start("a");
    expect(await graph.run({})).toMatchObject({ status: "failed", error: { code: "GraphNodeFailed", details: { phase: "merge", step: 0, cause: { message: "reducer" } } } });
  });

  it("events expose frozen state", async () => {
    const graph = new Graph({ id: "g", state: { log: append(z.string()) } })
      .node("a", () => ({ log: "a" })).node("b", (s) => ({ log: s.log.join("") })).edge("a", "b").edge("b", END).start("a");
    for await (const event of graph.stream({}))
      if (event.type === "step.end") expect(() => (event.state.log as string[]).push("x")).toThrow(TypeError);
  });

  it("run() equals the final event of stream()", async () => {
    const graph = new Graph({ id: "g", state: { log: append(z.string()) } })
      .node("a", () => ({ log: "a" })).edge("a", END).start("a");
    const events = await collect(graph.stream({}));
    const final = events.at(-1);
    if (final?.type !== "graph.end") throw new Error("expected graph.end");
    expect(await graph.run({})).toEqual({ ...final.outcome, runId: expect.any(String), startedAt: expect.any(String), endedAt: expect.any(String) });
  });

  it("concurrent runs of one graph keep separate state", async () => {
    const gate = deferred();
    const graph = new Graph({ id: "g", state: { v: last(z.number().optional()) } })
      .node("a", async (s) => { await gate.promise; return { v: s.v! + 1 }; }).edge("a", END).start("a");
    const one = graph.run({ v: 1 }), two = graph.run({ v: 10 });
    gate.resolve();
    expect([(await one).state.v, (await two).state.v]).toEqual([2, 11]);
  });
});
