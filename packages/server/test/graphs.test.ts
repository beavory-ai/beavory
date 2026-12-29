import { z } from "zod";
import { afterEach, describe, expect, it, vi } from "vitest";
import { END, Graph, MemoryGraphStore, append, defineNodeInterruption, last } from "@beavory/graph";
import { Agent, DEFAULT_CANCEL_REASON } from "@beavory/core";
import { MockModel } from "@beavory/core/testing";
import { Beavory, type GraphRegistration, type ServerOptions } from "../src/index.js";
import { runtimeFor } from "../src/runtime/context.js";
import { start, startServer } from "./helpers.js";

const linear = (id = "linear") => new Graph({ id, state: { v: last(z.number().optional()) } })
  .node("a", () => ({ v: 1 })).edge("a", END).start("a");
const drain = async (events: AsyncIterable<unknown>) => { for await (const _event of events); };

describe("graph registration", () => {
  it("a runtime may register only graphs", () => {
    expect(() => new Beavory({ graphs: [{ graph: linear(), store: new MemoryGraphStore() }] })).not.toThrow();
  });

  it("Beavory exposes registered graphs", () => {
    const store = new MemoryGraphStore();
    const beavory = new Beavory({ graphs: [{ graph: linear("a"), store }, { graph: linear("b"), store }] });
    expect(beavory.listGraphs().map(({ graph }) => graph.id)).toEqual(["a", "b"]);
    expect(beavory.getGraph("b").store).toBe(store);
    expect(() => beavory.getGraph("c")).toThrow(expect.objectContaining({ code: "GraphNotFound", message: "Graph not found: c" }));
  });

  it("duplicate or malformed graph registrations are rejected", () => {
    const store = new MemoryGraphStore();
    const invalid = expect.objectContaining({ code: "InvalidConfiguration" });
    expect(() => new Beavory({ graphs: [{ graph: linear(), store }, { graph: linear(), store }] })).toThrow(invalid);
    expect(() => new Beavory({ graphs: [{ graph: {} as never, store }] })).toThrow(invalid);
    // Only what the HTTP descriptor reads: without stream, the first run would be a 500.
    expect(() => new Beavory({ graphs: [{ graph: { id: "fake", describe: () => linear().describe() } as never, store }] })).toThrow(invalid);
    const { steps: _steps, ...partial } = { create: 1, claim: 1, renew: 1, step: 1, finish: 1, get: 1, list: 1, steps: 1, agents: 1, delete: 1, close: 1 };
    const missing = Object.fromEntries(Object.keys(partial).map((key) => [key, () => undefined]));
    expect(() => new Beavory({ graphs: [{ graph: linear(), store: missing as never }] })).toThrow(invalid);
    expect(() => new Beavory({ graphs: {} as never })).toThrow(invalid);
    expect(() => new Beavory({})).toThrow(expect.objectContaining({ message: "Register at least one Agent, Controller or graph" }));
  });

  it("shutdown cancels in-flight graph runs and waits for them", async () => {
    const store = new MemoryGraphStore();
    const close = vi.spyOn(store, "close");
    let started!: () => void;
    const running = new Promise<void>((resolve) => { started = resolve; });
    const graph = new Graph({ id: "slow", state: { v: last(z.number().optional()) } })
      .node("wait", (_state, ctx) => new Promise((_resolve, reject) => {
        started();
        ctx.signal.addEventListener("abort", () => reject(ctx.signal.reason), { once: true });
      }))
      .edge("wait", END).start("wait");
    const beavory = new Beavory({ graphs: [{ graph, store }] });
    const run = runtimeFor(beavory).track("slow", "r1", (signal) => drain(graph.stream({}, { store, runId: "r1", signal }))).catch(() => undefined);
    await running;
    await beavory.shutdown();
    const [stored] = (await store.list({ graphId: "slow" })).items;
    // Like an Agent cancelled with a string reason, the run records why it stopped, with no error.
    expect(stored).toMatchObject({ status: "cancelled", reason: "Beavory is shut down", error: null });
    expect(close).not.toHaveBeenCalled();
    await run;
    await expect(runtimeFor(beavory).track("slow", "r2", async () => undefined)).rejects.toMatchObject({ code: "Disposed" });
  });
});

const approval = defineNodeInterruption({
  id: "approve", version: 1,
  payloadSchema: z.object({ amount: z.number() }),
  responseSchema: z.object({ ok: z.boolean() }),
  resolve: (answer) => ({ approved: answer.ok }),
});
const approvalGraph = () => new Graph({ id: "approval", state: { approved: last(z.boolean().optional()), log: append(z.string()) } })
  .node("ask", (_state, ctx) => ctx.suspend(approval, { amount: 5 }))
  .node("done", (state) => ({ log: state.approved ? "yes" : "no" }))
  .edge("ask", "done").edge("done", END).interruption(approval).start("ask");

let hosts: { shutdown(): Promise<void> }[] = [];
afterEach(async () => { await Promise.all(hosts.map((host) => host.shutdown())); hosts = []; });
async function serve(graphs: GraphRegistration[], server?: ServerOptions<any>) {
  const host = await start({ graphs, server });
  hosts.push(host.server);
  const call = async (path: string, method = "GET", body?: unknown, user?: string) => {
    const response = await fetch(host.url + path, {
      method, headers: { ...(body === undefined ? {} : { "content-type": "application/json" }), ...(user ? { "x-user": user } : {}) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: response.status, data: response.status === 204 ? null : await response.json() };
  };
  return { ...host, call };
}
function parseEvents(text: string) {
  return text.split("\n\n").filter(Boolean).map((block) => {
    const lines = Object.fromEntries(block.split("\n").map((line) => [line.slice(0, line.indexOf(": ")), line.slice(line.indexOf(": ") + 2)]));
    const data = JSON.parse(lines.data!);
    expect(lines.event).toBe(data.type);
    return data;
  });
}
async function streamEvents(url: string, body: unknown) {
  const response = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  expect(response.headers.get("content-type")).toContain("text/event-stream");
  return parseEvents(await response.text());
}

describe("graph routes", () => {
  it("lists and describes registered graphs", async () => {
    const graph = approvalGraph();
    const { call } = await serve([{ graph, store: new MemoryGraphStore() }]);
    const expected = { ...graph.describe(), links: { runs: "/api/graphs/approval/runs" } };
    expect((await call("/api/graphs")).data).toEqual([expected]);
    expect((await call("/api/graphs/approval")).data).toEqual(expected);
    expect((await call("/api/graphs/missing")).status).toBe(404);
  });

  it("run takes options and answers the outcome without its checkpoint", async () => {
    const graph = new Graph({ id: "tenant", state: { tenant: last(z.string().optional()) }, contextSchema: z.object({ tenant: z.string() }) })
      .node("a", (_state, ctx) => ({ tenant: ctx.context.tenant })).edge("a", END).start("a");
    const { call } = await serve([{ graph, store: new MemoryGraphStore() }]);
    const { status, data } = await call("/api/graphs/tenant/run", "POST", { input: {}, options: { runId: "r1", context: { tenant: "acme" } } });
    expect(status).toBe(200);
    expect(data).toEqual({
      graphId: "tenant", runId: "r1", status: "completed", reason: null, state: { tenant: "acme" }, interrupts: [], error: null,
      startedAt: expect.any(String), endedAt: expect.any(String),
    });
    expect((await call("/api/graphs/tenant/runs/r1")).data).toMatchObject({ status: "completed", context: { tenant: "acme" } });
    expect(await call("/api/graphs/tenant/run", "POST", { input: {}, options: { context: { tenant: 5 } } }))
      .toMatchObject({ status: 400, data: { error: { code: "InvalidData" } } });
  });

  it("a suspended run answers its interrupts, and run with resume completes it; a second resume conflicts", async () => {
    const { call } = await serve([{ graph: approvalGraph(), store: new MemoryGraphStore() }]);
    const { status, data } = await call("/api/graphs/approval/run", "POST", { input: {} });
    expect(status).toBe(200);
    expect(data).toMatchObject({ graphId: "approval", status: "suspended", runId: expect.any(String), interrupts: [{ id: "0:ask", payload: { amount: 5 } }] });
    expect(data).not.toHaveProperty("checkpoint");
    const resume = { runId: data.runId, answers: [{ interrupt: { id: data.interrupts[0].id }, value: { ok: true } }] };
    const resumed = await call("/api/graphs/approval/run", "POST", { resume });
    expect(resumed).toMatchObject({ status: 200, data: { runId: data.runId, status: "completed", state: { approved: true, log: ["yes"] } } });
    expect(await call("/api/graphs/approval/run", "POST", { resume })).toMatchObject({ status: 409, data: { error: { code: "GraphRunConflict" } } });
  });

  describe("recover", () => {
    /** The graph package's lease: a run stays its writer's for 5 minutes after its last write. */
    const LEASE_MS = 300_000;
    const chain = (gate?: Promise<void>) => {
      const counts = { a: 0 };
      const graph = new Graph({ id: "chain", state: { log: append(z.string()) } })
        .node("a", async () => { if (counts.a++ === 0 && gate) await gate; return { log: "a" }; })
        .node("b", () => ({ log: "b" })).edge("a", "b").edge("b", END).start("a");
      return { graph, counts };
    };
    afterEach(() => { vi.useRealTimers(); });

    it("an abort cancels a crashed run once its lease expired; a live lease is 409, and a failed write leaves the run running", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      const { graph, counts } = chain(), store = new MemoryGraphStore(), { call } = await serve([{ graph, store }]);
      const crash = async (runId: string) => {
        const events = graph.stream({}, { store, runId });
        let result: IteratorResult<{ type: string }, void>;
        do result = await events.next(); while (!result.done && result.value.type !== "step.end");
      };
      await crash("r1");
      const abort = (runId: string) => call(`/api/graphs/chain/runs/${runId}/abort`, "POST", { reason: "given up" });
      expect(await abort("r1")).toMatchObject({ status: 409, data: { error: { code: "GraphRunConflict" } } });
      expect(await store.get("chain", "r1")).toMatchObject({ status: "running" });
      vi.setSystemTime(Date.now() + LEASE_MS + 1);
      expect((await abort("r1")).status).toBe(204);
      expect(await store.get("chain", "r1")).toMatchObject({ status: "cancelled", reason: "given up", error: null, leaseExpiresAt: null });
      expect(counts.a).toBe(1);
      expect((await abort("r1")).status).toBe(409);
      await crash("r2");
      vi.setSystemTime(Date.now() + LEASE_MS + 1);
      const finish = store.finish.bind(store);
      store.finish = async () => { throw new Error("database down"); };
      expect((await abort("r2")).status).toBe(500);
      store.finish = finish;
      expect(await store.get("chain", "r2")).toMatchObject({ status: "running" });
      vi.setSystemTime(Date.now() + LEASE_MS + 1);
      expect((await abort("r2")).status).toBe(204);
    });

    it("continues a crashed run once its lease expired; a live lease is 409 and a missing run 404", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      const { graph, counts } = chain();
      const store = new MemoryGraphStore();
      const { call, url } = await serve([{ graph, store }]);
      // A process that stored step 0 and then died, without finishing the run.
      const events = graph.stream({}, { store, runId: "r1" });
      let result: IteratorResult<{ type: string }, void>;
      do result = await events.next(); while (!result.done && result.value.type !== "step.end");
      expect(await call("/api/graphs/chain/run", "POST", { recover: { runId: "r1" } })).toMatchObject({ status: 409, data: { error: { code: "GraphRunConflict" } } });
      vi.setSystemTime(Date.now() + LEASE_MS + 1);
      expect(await call("/api/graphs/chain/run", "POST", { recover: { runId: "r1" } }))
        .toMatchObject({ status: 200, data: { runId: "r1", status: "completed", state: { log: ["a", "b"] } } });
      expect(counts.a).toBe(1);
      expect((await call("/api/graphs/chain/runs/r1")).data).toMatchObject({ status: "completed", leaseExpiresAt: null });
      expect(await call("/api/graphs/chain/run", "POST", { recover: { runId: "missing" } })).toMatchObject({ status: 404, data: { error: { code: "GraphRunNotFound" } } });
      // The stream names the recovered run in its header.
      const crashed = graph.stream({}, { store, runId: "r2" });
      do result = await crashed.next(); while (!result.done && result.value.type !== "step.end");
      vi.setSystemTime(Date.now() + LEASE_MS + 1);
      const streamed = await fetch(url + "/api/graphs/chain/stream", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ recover: { runId: "r2" } }) });
      expect(streamed.headers.get("beavory-run-id")).toBe("r2");
      expect(parseEvents(await streamed.text()).at(-1)).toMatchObject({ type: "graph.end", outcome: { runId: "r2", status: "completed" } });
    });

    it("retries a failed run, as an Agent recover retries a failed execution; a completed, cancelled or stopped run is 409", async () => {
      let failures = 2;
      const graph = new Graph({ id: "flaky", state: { log: append(z.string()) } })
        .node("a", () => ({ log: "a" }))
        .node("b", () => { if (failures-- > 0) throw new Error("flaky"); return { log: "b" }; }).edge("a", "b").edge("b", END).start("a");
      const store = new MemoryGraphStore();
      const { call, url } = await serve([{ graph, store }]);
      expect(await call("/api/graphs/flaky/run", "POST", { input: {}, options: { runId: "r1" } }))
        .toMatchObject({ status: 200, data: { status: "failed", reason: "GraphNodeFailed", state: { log: ["a"] } } });
      expect((await call("/api/graphs/flaky/runs/r1")).data).toMatchObject({ status: "failed", reason: "GraphNodeFailed", error: { code: "GraphNodeFailed" } });
      // Fails again from the step that failed, then succeeds; the stream names the run in its header.
      expect(await call("/api/graphs/flaky/run", "POST", { recover: { runId: "r1" } }))
        .toMatchObject({ status: 200, data: { runId: "r1", status: "failed", reason: "GraphNodeFailed", state: { log: ["a"] } } });
      const streamed = await fetch(url + "/api/graphs/flaky/stream", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ recover: { runId: "r1" } }) });
      expect(streamed.headers.get("beavory-run-id")).toBe("r1");
      expect(parseEvents(await streamed.text()).at(-1))
        .toMatchObject({ type: "graph.end", outcome: { runId: "r1", status: "completed", reason: null, error: null, state: { log: ["a", "b"] } } });
      expect((await call("/api/graphs/flaky/runs/r1")).data).toMatchObject({ status: "completed", reason: null, error: null });
      expect(await call("/api/graphs/flaky/run", "POST", { recover: { runId: "r1" } })).toMatchObject({ status: 409, data: { error: { code: "GraphRunConflict" } } });
      for (const [runId, outcome] of [["c", { status: "cancelled", reason: "stop" }], ["s", { status: "stopped", reason: "GraphStepLimit" }]] as const) {
        const run = await store.create({ graphId: "flaky", runId, input: {} });
        await store.finish("flaky", runId, run.version, outcome);
        expect(await call("/api/graphs/flaky/run", "POST", { recover: { runId } })).toMatchObject({ status: 409, data: { error: { code: "GraphRunConflict" } } });
      }
    });

    it("a continuation at maxSteps resolves: a recover with nothing left completes, a resume past the limit stops", async () => {
      const store = new MemoryGraphStore();
      const finish = store.finish.bind(store);
      let refusals = 1;
      store.finish = async (graphId, runId, version, outcome) => {
        if (outcome.status === "completed" && refusals-- > 0) throw new Error("database down");
        return finish(graphId, runId, version, outcome);
      };
      const late = new Graph({ id: "late", state: { approved: last(z.boolean().optional()) } })
        .node("first", () => ({})).node("ask", (_state, ctx) => ctx.suspend(approval, { amount: 5 }))
        .edge("first", "ask").edge("ask", END).interruption(approval).start("first");
      const { call } = await serve([{ graph: chain().graph, store }, { graph: late, store }]);
      expect((await call("/api/graphs/chain/run", "POST", { input: {}, options: { runId: "r1", maxSteps: 2 } })).data).toMatchObject({ status: "failed" });
      expect(await call("/api/graphs/chain/run", "POST", { recover: { runId: "r1" }, options: { maxSteps: 2 } }))
        .toMatchObject({ status: 200, data: { status: "completed", state: { log: ["a", "b"] } } });
      const { runId } = (await call("/api/graphs/late/run", "POST", { input: {} })).data;
      const resume = { runId, answers: [{ interrupt: { id: "1:ask" }, value: { ok: true } }] };
      expect(await call("/api/graphs/late/run", "POST", { resume, options: { maxSteps: 1 } }))
        .toMatchObject({ status: 200, data: { status: "stopped", reason: "GraphStepLimit", error: null } });
      expect((await call(`/api/graphs/late/runs/${runId}`)).data).toMatchObject({ status: "stopped", interrupts: [] });
    });

    it("refuses a malformed recover body with 400", async () => {
      const { call } = await serve([{ graph: chain().graph, store: new MemoryGraphStore() }]);
      for (const body of [
        { recover: { runId: "" } },
        { recover: {}, input: 1 },
        { recover: { runId: "r1" }, input: {} },
        { recover: { runId: "r1" }, resume: { runId: "r1", answers: [] } },
        { recover: { runId: "r1", answers: [] } },
        { recover: "r1" },
        { recover: { runId: "r1" }, options: { runId: "r2" } },
      ])
        expect(await call("/api/graphs/chain/run", "POST", body), JSON.stringify(body)).toMatchObject({ status: 400, data: { error: { code: "InvalidRequest" } } });
      // Input is graph state: a `recover` key inside it is not a continuation over HTTP.
      expect((await call("/api/graphs/chain/run", "POST", { input: { recover: { runId: "r1" } } })).status).toBe(400);
    });

    it("the writer a recover took the run from answers 409 GraphRunConflict", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      let release!: () => void;
      const { graph, counts } = chain(new Promise<void>((done) => { release = done; }));
      const store = new MemoryGraphStore();
      const { call } = await serve([{ graph, store }]);
      const old = call("/api/graphs/chain/run", "POST", { input: {}, options: { runId: "r1" } });
      await vi.waitFor(() => expect(counts.a).toBe(1));
      vi.setSystemTime(Date.now() + LEASE_MS + 1);
      // Released either way, so a failure here never leaves the old request open.
      try { expect(await call("/api/graphs/chain/run", "POST", { recover: { runId: "r1" } })).toMatchObject({ status: 200, data: { status: "completed" } }); }
      finally { release(); }
      expect(await old).toMatchObject({ status: 409, data: { error: { code: "GraphRunConflict" } } });
      expect((await call("/api/graphs/chain/runs/r1")).data).toMatchObject({ status: "completed" });
    });

    it("the stream a recover took the run from ends with a failed GraphRunConflict graph.end; the stored run tells its real status", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      let release!: () => void;
      const { graph, counts } = chain(new Promise<void>((done) => { release = done; }));
      const store = new MemoryGraphStore();
      const { call, url } = await serve([{ graph, store }]);
      const warn = vi.spyOn(console, "warn");
      const old = fetch(url + "/api/graphs/chain/stream", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ input: {}, options: { runId: "r1" } }) });
      await vi.waitFor(() => expect(counts.a).toBe(1));
      vi.setSystemTime(Date.now() + LEASE_MS + 1);
      try { expect(await call("/api/graphs/chain/run", "POST", { recover: { runId: "r1" } })).toMatchObject({ status: 200, data: { status: "completed" } }); }
      finally { release(); }
      const events = parseEvents(await (await old).text());
      expect(events.at(-1)).toMatchObject({ type: "graph.end", outcome: { runId: "r1", status: "failed", error: { code: "GraphRunConflict", retryable: false } } });
      expect((await call("/api/graphs/chain/runs/r1")).data).toMatchObject({ status: "completed" });
      expect(warn).not.toHaveBeenCalled();
      warn.mockRestore();
    });
  });

  it("a bad answer is 400 and the run stays suspended", async () => {
    const { call } = await serve([{ graph: approvalGraph(), store: new MemoryGraphStore() }]);
    const { runId } = (await call("/api/graphs/approval/run", "POST", { input: {} })).data;
    const answer = (id: string, value: unknown) => ({ interrupt: { id }, value });
    const resume = (answers: unknown[], target = runId) => call("/api/graphs/approval/run", "POST", { resume: { runId: target, answers } });
    expect(await resume([answer("0:ask", { ok: "yes" })])).toMatchObject({ status: 400, data: { error: { code: "InvalidData" } } });
    expect(await resume([answer("0:ask", { ok: true }), answer("9:typo", {})])).toMatchObject({ status: 404, data: { error: { code: "InterruptNotFound" } } });
    expect((await call(`/api/graphs/approval/runs/${runId}`)).data.status).toBe("suspended");
    expect((await resume([])).status).toBe(400);
    expect((await resume([], "missing")).data.error.code).toBe("GraphRunNotFound");
  });

  it("old request shapes are refused, naming the field, and the old resume routes are gone", async () => {
    const { call, url } = await serve([{ graph: approvalGraph(), store: new MemoryGraphStore() }]);
    const { runId, interrupts } = (await call("/api/graphs/approval/run", "POST", { input: {} })).data;
    const answers = [{ interrupt: { id: interrupts[0].id }, value: { ok: true } }];
    const refused = (field: string) => ({ status: 400, data: { error: { code: "InvalidRequest", message: expect.stringContaining(field) } } });
    expect((await call(`/api/graphs/approval/runs/${runId}/resume`, "POST", { answers: { "0:ask": { ok: true } } })).status).toBe(404);
    expect((await call(`/api/graphs/approval/runs/${runId}/resume/stream`, "POST", { answers: { "0:ask": { ok: true } } })).status).toBe(404);
    expect(await call("/api/graphs/approval/run", "POST", { input: {}, runId: "r2" })).toMatchObject(refused("runId"));
    expect(await call("/api/graphs/approval/run", "POST", { input: {}, maxSteps: 3 })).toMatchObject(refused("maxSteps"));
    expect(await call("/api/graphs/approval/run", "POST", { input: {}, options: { runId: "r2", limit: 1 } })).toMatchObject(refused("limit"));
    expect(await call("/api/graphs/approval/run", "POST", { resume: { runId, answers }, options: { runId: "r2" } })).toMatchObject(refused("runId"));
    expect(await call("/api/graphs/approval/run", "POST", { resume: { runId, answers: { "0:ask": { ok: true } } } })).toMatchObject(refused("answers"));
    expect(await call("/api/graphs/approval/run", "POST", { resume: { runId, answers: [{ interrupt: { id: "0:ask", node: "ask" }, value: 1 }] } })).toMatchObject(refused("interrupt"));
    expect(await call("/api/graphs/approval/run", "POST", { resume: { runId, answers: [{ interrupt: { id: "0:ask" } }] } })).toMatchObject(refused("value"));
    expect(await call("/api/graphs/approval/run", "POST", { resume: { runId: ".", answers } })).toMatchObject(refused("runId"));
    expect(await call("/api/graphs/approval/run", "POST", { input: {}, resume: { runId, answers } })).toMatchObject(refused("resume"));
    // Input is graph state: a `resume` key inside it is not a continuation over HTTP.
    expect((await call("/api/graphs/approval/run", "POST", { input: { resume: { runId, answers } } })).status).toBe(400);
    const streamed = await fetch(url + "/api/graphs/approval/stream", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ input: {}, runId: "r3" }) });
    expect(streamed.status).toBe(400);
    expect((await call(`/api/graphs/approval/runs/${runId}`)).data.status).toBe("suspended");
    expect((await call("/api/graphs/approval/runs")).data.items).toHaveLength(1);
  });

  it("invalid input is 400 and creates no run", async () => {
    const graph = new Graph({ id: "typed", state: { v: last(z.number().optional()) } }).node("a", () => ({ v: 1 })).edge("a", END).start("a");
    const { call } = await serve([{ graph, store: new MemoryGraphStore() }]);
    expect(await call("/api/graphs/typed/run", "POST", { input: { bad: true } })).toMatchObject({ status: 400, data: { error: { code: "InvalidData" } } });
    expect((await call("/api/graphs/typed/run", "POST", {})).status).toBe(400);
    expect((await call("/api/graphs/typed/runs")).data.items).toEqual([]);
  });

  it("a failed run is a 200 result with a safe error, and its streamed outcome too", async () => {
    const graph = new Graph({ id: "boom", state: { v: last(z.number().optional()) } })
      .node("a", () => { throw new Error("secret"); }).edge("a", END).start("a");
    const { call, url } = await serve([{ graph, store: new MemoryGraphStore() }]);
    const { status, data } = await call("/api/graphs/boom/run", "POST", { input: {} });
    expect(status).toBe(200);
    expect(data).toMatchObject({ status: "failed", error: { code: "GraphNodeFailed" } });
    expect(JSON.stringify(data)).not.toContain("secret");
    const events = await streamEvents(url + "/api/graphs/boom/stream", { input: {} });
    expect(events.at(-1)).toMatchObject({ type: "graph.end", outcome: { status: "failed", error: { code: "GraphNodeFailed" } } });
    expect(JSON.stringify(events)).not.toContain("secret");
  });

  it("stream sends graph.started first and every event in order", async () => {
    const graph = new Graph({ id: "events", state: { log: append(z.string()) } })
      .node("a", (_state, ctx) => { ctx.progress({ note: "hi" }); ctx.progress(null); return { log: "a" }; })
      .node("b", () => ({ log: "b" })).edge("a", "b").edge("b", END).start("a");
    const { url } = await serve([{ graph, store: new MemoryGraphStore() }]);
    const response = await fetch(url + "/api/graphs/events/stream", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ input: {}, options: { runId: "заказ 1" } }) });
    expect(response.headers.get("beavory-run-id")).toBe(encodeURIComponent("заказ 1"));
    const events = parseEvents(await response.text());
    expect(events[0].runId).toBe("заказ 1");
    expect(decodeURIComponent((await fetch(url + "/api/graphs/events/stream", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ input: {} }) })).headers.get("beavory-run-id")!))
      .toMatch(/^[0-9a-f-]{36}$/);
    expect(events.map((event) => event.type)).toEqual([
      "graph.started", "step.start", "node.progress", "node.progress", "node.end", "step.end", "step.start", "node.end", "step.end", "graph.end",
    ]);
    expect(events.at(-1)).toMatchObject({ outcome: { graphId: "events", runId: events[0].runId, status: "completed", state: { log: ["a", "b"] }, error: null } });
    expect(events[0]).toMatchObject({ graphId: "events", runId: expect.any(String) });
    expect(events[2]).toMatchObject({ node: "a", progress: { note: "hi" } });
    expect(events[3]).toMatchObject({ node: "a", progress: null });
  });

  it("a node's non-JSON progress ends the streamed run with an InvalidData graph.end and no warning", async () => {
    const warn = vi.spyOn(console, "warn");
    const graph = new Graph({ id: "progress", state: { v: last(z.number().optional()) } })
      .node("a", (_state, ctx) => { ctx.progress(new Map() as never); return {}; }).edge("a", END).start("a");
    const { url } = await serve([{ graph, store: new MemoryGraphStore() }]);
    try {
      const events = await streamEvents(url + "/api/graphs/progress/stream", { input: {} });
      expect(events.at(-1)).toMatchObject({ type: "graph.end", outcome: { status: "failed", error: { code: "InvalidData" } } });
      expect(warn).not.toHaveBeenCalled();
    } finally { warn.mockRestore(); }
  });

  it("checkpoints never reach the client", async () => {
    const { call, url } = await serve([{ graph: approvalGraph(), store: new MemoryGraphStore() }]);
    const run = (await call("/api/graphs/approval/run", "POST", { input: {} })).data;
    const read = (await call(`/api/graphs/approval/runs/${run.runId}`)).data;
    const list = (await call("/api/graphs/approval/runs")).data;
    const events = await streamEvents(url + "/api/graphs/approval/stream", { input: {} });
    expect(events.at(-1)).toMatchObject({ type: "graph.suspended", outcome: { status: "suspended", interrupts: [{ id: "0:ask" }], endedAt: null } });
    expect(events.at(-1).outcome).not.toHaveProperty("checkpoint");
    for (const value of [run, read, list, events]) expect(JSON.stringify(value)).not.toContain("checkpoint");
  });

  it("a disconnected stream still completes the run", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const finished = vi.fn();
    const graph = new Graph({ id: "slow", state: { log: append(z.string()) } })
      .node("a", () => ({ log: "a" })).node("b", async () => { await gate; finished(); return { log: "b" }; })
      .edge("a", "b").edge("b", END).start("a");
    const { url, call } = await serve([{ graph, store: new MemoryGraphStore() }]);
    const controller = new AbortController();
    const response = await fetch(url + "/api/graphs/slow/stream", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ input: {} }), signal: controller.signal,
    });
    const reader = response.body!.getReader();
    const first = parseEvents(new TextDecoder().decode((await reader.read()).value).split("\n\n")[0]! + "\n\n")[0];
    expect(first.type).toBe("graph.started");
    controller.abort();
    await reader.cancel().catch(() => undefined);
    // Give the server time to see the disconnect: a run cancelled by it would be stored cancelled by now.
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect((await call(`/api/graphs/slow/runs/${first.runId}`)).data.status).toBe("running");
    release();
    await expect.poll(async () => (await call(`/api/graphs/slow/runs/${first.runId}`)).data.status, { timeout: 2000 }).toBe("completed");
    expect(finished).toHaveBeenCalledOnce();
    expect((await call(`/api/graphs/slow/runs/${first.runId}`)).data.state).toEqual({ log: ["a", "b"] });
  });

  it("runs are confined to the caller's scope", async () => {
    const auth = {
      provider: { async authenticate(request: Request) { const id = request.headers.get("x-user"); return id ? { id } : null; } },
      scope: (user: { id: string }) => ({ userId: user.id }),
    };
    const { call } = await serve([{ graph: approvalGraph(), store: new MemoryGraphStore() }], { auth });
    const run = await call("/api/graphs/approval/run", "POST", { input: {} }, "u1");
    const base = `/api/graphs/approval/runs/${run.data.runId}`;
    expect((await call(base, "GET", undefined, "u1")).data.scope).toEqual({ userId: "u1" });
    expect((await call(base, "GET", undefined, "u2")).status).toBe(404);
    expect((await call(base + "/steps", "GET", undefined, "u2")).status).toBe(404);
    expect((await call(base + "/agents", "GET", undefined, "u2")).status).toBe(404);
    const resume = { runId: run.data.runId, answers: [{ interrupt: { id: "0:ask" }, value: { ok: true } }] };
    expect((await call("/api/graphs/approval/run", "POST", { resume }, "u2")).status).toBe(404);
    expect((await call(base, "DELETE", undefined, "u2")).status).toBe(404);
    expect((await call("/api/graphs/approval/runs", "GET", undefined, "u2")).data.items).toEqual([]);
    expect((await call(base, "GET", undefined, "u1")).data.status).toBe("suspended");
  });

  it("runs list filters by status and pages; unknown status is 400", async () => {
    const { call } = await serve([{ graph: approvalGraph(), store: new MemoryGraphStore() }]);
    const first = (await call("/api/graphs/approval/run", "POST", { input: {} })).data;
    await call("/api/graphs/approval/run", "POST", { input: {} });
    await call("/api/graphs/approval/run", "POST", { resume: { runId: first.runId, answers: [{ interrupt: { id: "0:ask" }, value: { ok: false } }] } });
    const completed = await call("/api/graphs/approval/runs?status=completed");
    expect(completed.data.items.map((run: { runId: string }) => run.runId)).toEqual([first.runId]);
    expect(await call("/api/graphs/approval/runs?status=stopped")).toMatchObject({ status: 200, data: { items: [] } });
    const page = await call("/api/graphs/approval/runs?limit=1");
    expect(page.data.items).toHaveLength(1);
    const next = await call("/api/graphs/approval/runs?limit=1&cursor=" + encodeURIComponent(page.data.nextCursor));
    expect(next.data.items).toHaveLength(1);
    expect((await call("/api/graphs/approval/runs?status=done")).status).toBe(400);
  });

  it("steps page in order and delete removes a run", async () => {
    const graph = new Graph({ id: "three", state: { log: append(z.string()) } })
      .node("a", () => ({ log: "a" })).node("b", () => ({ log: "b" })).node("c", () => ({ log: "c" }))
      .edge("a", "b").edge("b", "c").edge("c", END).start("a");
    const { call } = await serve([{ graph, store: new MemoryGraphStore() }]);
    const { runId } = (await call("/api/graphs/three/run", "POST", { input: {} })).data;
    const first = await call(`/api/graphs/three/runs/${runId}/steps?limit=2`);
    expect(first.data.items.map((step: { index: number }) => step.index)).toEqual([0, 1]);
    const second = await call(`/api/graphs/three/runs/${runId}/steps?limit=2&cursor=` + encodeURIComponent(first.data.nextCursor));
    expect(second.data.items.map((step: { nodes: string[] }) => step.nodes)).toEqual([["c"]]);
    expect((await call(`/api/graphs/three/runs/${runId}`, "DELETE")).status).toBe(204);
    expect((await call(`/api/graphs/three/runs/${runId}`)).status).toBe(404);
    expect((await call(`/api/graphs/three/runs/${runId}`, "DELETE")).status).toBe(404);
  });

  it("sends the Agents of a run, live and stored, without the text of their errors", async () => {
    const agent = new Agent({ id: "graph-writer", model: new MockModel([{ text: "ok" }, { error: new Error("secret host 10.0.0.1") }] as never) });
    const graph = new Graph({ id: "writes", state: { v: last(z.string().optional()) } })
      .node("a", async (_state, { signal }) => ({ v: (await agent.generate("one", { signal })).text }))
      .node("b", async (_state, { signal }) => { await agent.generate("two", { signal }); }).edge("a", "b").edge("b", END).start("a");
    const { url, call } = await serve([{ graph, store: new MemoryGraphStore() }]);
    const response = await fetch(url + "/api/graphs/writes/stream", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ input: {}, options: { runId: "r" } }) });
    const live = await response.text();
    expect(live).toContain("event: node.agent");
    const { data } = await call("/api/graphs/writes/runs/r/agents");
    expect(data.items).toMatchObject([
      { node: "a", step: 0, agentId: "graph-writer", stream: { status: "completed", error: null } }, { node: "b", step: 1, stream: { status: "failed", error: { code: expect.any(String) } } },
    ]);
    expect(live + JSON.stringify(data)).not.toContain("secret host");
    const page = (await call("/api/graphs/writes/runs/r/agents?limit=1")).data;
    expect((await call("/api/graphs/writes/runs/r/agents?limit=1&cursor=" + encodeURIComponent(page.nextCursor))).data.items).toMatchObject([{ node: "b" }]);
    expect((await call("/api/graphs/writes/runs/none/agents")).status).toBe(404);
  });

  it("a stream whose store breaks after graph.started ends with a safe failed graph.end", async () => {
    class BrokenStore extends MemoryGraphStore {
      // Refuses every outcome, so the runner cannot store a failure either and the stream itself breaks.
      override async finish(): ReturnType<MemoryGraphStore["finish"]> { throw new Error("disk gone"); }
    }
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { url } = await serve([{ graph: linear("broken"), store: new BrokenStore() }]);
    const events = await streamEvents(url + "/api/graphs/broken/stream", { input: {} });
    expect(events[0].type).toBe("graph.started");
    expect(events.at(-1)).toMatchObject({
      type: "graph.end", outcome: { graphId: "broken", runId: events[0].runId, status: "failed", startedAt: events[0].startedAt, error: { code: expect.any(String) } },
    });
    expect(JSON.stringify(events)).not.toContain("disk gone");
    error.mockRestore();
  });

  it("abort stops a running run: its node observes the abort and the run is stored cancelled", async () => {
    const store = new MemoryGraphStore();
    let observed: unknown;
    const graph = new Graph({ id: "waits", state: { v: last(z.number().optional()) } })
      .node("a", (_state, ctx) => new Promise((_resolve, reject) => ctx.signal.addEventListener("abort", () => {
        observed = ctx.signal.reason;
        reject(ctx.signal.reason);
      })))
      .edge("a", END).start("a");
    const auth = {
      provider: { async authenticate(request: Request) { const id = request.headers.get("x-user"); return id ? { id } : null; } },
      scope: (user: { id: string }) => ({ userId: user.id }),
    };
    const { call } = await serve([{ graph, store }, { graph: linear(), store: new MemoryGraphStore() }], { auth });
    const pending = call("/api/graphs/waits/run", "POST", { input: {} }, "u1");
    await expect.poll(async () => (await store.list({ graphId: "waits" })).items.length).toBe(1);
    const { runId } = (await store.list({ graphId: "waits" })).items[0]!;
    const path = `/api/graphs/waits/runs/${runId}/abort`;
    expect((await call(path, "POST", {}, "u2")).status).toBe(404);
    expect((await call(path, "POST", { reason: 1 }, "u1")).status).toBe(400);
    expect(observed).toBeUndefined();
    expect((await call(path, "POST", { reason: "user left" }, "u1")).status).toBe(204);
    // Nodes see the reason as an Agent's tools do: the string given.
    expect(observed).toBe("user left");
    expect((await store.get("waits", runId))).toMatchObject({ status: "cancelled", reason: "user left", error: null });
    // Like an Agent's cancelled outcome: the reason, and no error.
    expect(await pending).toMatchObject({ status: 200, data: { runId, status: "cancelled", reason: "user left", error: null } });
    expect((await call(`/api/graphs/waits/runs/${runId}`, "GET", undefined, "u1")).data).toMatchObject({ status: "cancelled", reason: "user left", error: null });
    expect(await call(path, "POST", {}, "u1")).toMatchObject({ status: 409, data: { error: { code: "GraphRunConflict" } } });
    const done = (await call("/api/graphs/linear/run", "POST", { input: {} }, "u1")).data;
    expect((await call(`/api/graphs/linear/runs/${done.runId}/abort`, "POST", {}, "u1")).status).toBe(409);
  });

  it("an abort without a reason records core's default cancel message, as an Agent abort does", async () => {
    const store = new MemoryGraphStore();
    const graph = new Graph({ id: "waits", state: { v: last(z.number().optional()) } })
      .node("a", (_state, ctx) => new Promise((_resolve, reject) => ctx.signal.addEventListener("abort", () => reject(ctx.signal.reason))))
      .edge("a", END).start("a");
    const { call } = await serve([{ graph, store }]);
    const pending = call("/api/graphs/waits/run", "POST", { input: {} });
    await expect.poll(async () => (await store.list({ graphId: "waits" })).items.length).toBe(1);
    const { runId } = (await store.list({ graphId: "waits" })).items[0]!;
    expect((await call(`/api/graphs/waits/runs/${runId}/abort`, "POST", {})).status).toBe(204);
    expect(await store.get("waits", runId)).toMatchObject({ status: "cancelled", reason: DEFAULT_CANCEL_REASON, error: null });
    expect((await pending).status).toBe(200);
  });

  it("an abort of a suspended run cancels it, as an Agent abort cancels a waiting execution; then it is 409", async () => {
    const store = new MemoryGraphStore();
    const { call } = await serve([{ graph: approvalGraph(), store }]);
    const { runId } = (await call("/api/graphs/approval/run", "POST", { input: {} })).data;
    const path = `/api/graphs/approval/runs/${runId}/abort`;
    expect((await call(path, "POST", { reason: "no answer" })).status).toBe(204);
    expect(await store.get("approval", runId)).toMatchObject({ status: "cancelled", reason: "no answer", error: null, interrupts: [], checkpoint: null, leaseExpiresAt: null });
    expect(await call(path, "POST", {})).toMatchObject({ status: 409, data: { error: { code: "GraphRunConflict" } } });
    const resume = { runId, answers: [{ interrupt: { id: "0:ask" }, value: { ok: true } }] };
    expect(await call("/api/graphs/approval/run", "POST", { resume })).toMatchObject({ status: 409, data: { error: { code: "GraphRunConflict" } } });
    const other = (await call("/api/graphs/approval/run", "POST", { input: {} })).data.runId;
    expect((await call(`/api/graphs/approval/runs/${other}/abort`, "POST", {})).status).toBe(204);
    expect(await store.get("approval", other)).toMatchObject({ status: "cancelled", reason: DEFAULT_CANCEL_REASON });
    expect(await call("/api/graphs/approval/runs/missing/abort", "POST", {})).toMatchObject({ status: 404 });
  });

  it("an abort of a suspended run retries a cancel the store failed once; a second failure answers the error", async () => {
    const store = new MemoryGraphStore();
    const finish = store.finish.bind(store);
    let refusals = 0;
    store.finish = async (graphId, runId, version, outcome) => {
      if (outcome.status === "cancelled" && refusals-- > 0) throw new Error("database down");
      return finish(graphId, runId, version, outcome);
    };
    const { call } = await serve([{ graph: approvalGraph(), store }]);
    const { runId } = (await call("/api/graphs/approval/run", "POST", { input: {} })).data;
    refusals = 1;
    expect((await call(`/api/graphs/approval/runs/${runId}/abort`, "POST", { reason: "no answer" })).status).toBe(204);
    expect(await store.get("approval", runId)).toMatchObject({ status: "cancelled", reason: "no answer" });
    const other = (await call("/api/graphs/approval/run", "POST", { input: {} })).data.runId;
    refusals = 2;
    expect((await call(`/api/graphs/approval/runs/${other}/abort`, "POST", {})).status).toBe(500);
    // Claimed but not cancelled: the claim is given back, so the run can still be answered or aborted.
    expect(await store.get("approval", other)).toMatchObject({ status: "suspended", checkpoint: expect.any(Object), leaseExpiresAt: null });
    expect((await call(`/api/graphs/approval/runs/${other}/abort`, "POST", {})).status).toBe(204);
  });

  it.each(["starts", "ended"] as const)("an abort or a delete while a run's suspension is stored (its write %s) still ends the run", async (moment) => {
    const store = new MemoryGraphStore(), finish = store.finish.bind(store);
    let storing = Promise.withResolvers<void>(), go = Promise.withResolvers<void>();
    store.finish = async (graphId, runId, version, outcome) => {
      const gate = async () => { if (outcome.status === "suspended") { storing.resolve(); await go.promise; } };
      if (moment === "starts") await gate();
      const run = await finish(graphId, runId, version, outcome);
      if (moment === "ended") await gate();
      return run;
    };
    const { call } = await serve([{ graph: approvalGraph(), store }]);
    for (const [method, path] of [["POST", "/api/graphs/approval/runs/r1/abort"], ["DELETE", "/api/graphs/approval/runs/r2"]] as const) {
      [storing, go] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
      const runId = method === "POST" ? "r1" : "r2";
      const running = call("/api/graphs/approval/run", "POST", { input: {}, options: { runId } });
      await storing.promise;
      const ending = call(path, method, method === "POST" ? { reason: "given up" } : undefined);
      await new Promise((resolve) => setTimeout(resolve, 20));
      go.resolve();
      expect((await ending).status).toBe(204);
      expect(await running).toMatchObject({ status: 200, data: { status: "suspended" } });
      const stored = await store.get("approval", runId);
      if (method === "POST") expect(stored).toMatchObject({ status: "cancelled", reason: "given up", interrupts: [], checkpoint: null });
      else expect(stored).toBeNull();
    }
  });

  it("an abort whose reason cannot be stored is refused before anything stops, for a suspended and a running run", async () => {
    const store = new MemoryGraphStore(), go = Promise.withResolvers<object>(), started = Promise.withResolvers<void>();
    const waits = new Graph({ id: "waits", state: {} }).node("a", () => { started.resolve(); return go.promise; }).edge("a", END).start("a");
    const { call } = await serve([{ graph: approvalGraph(), store }, { graph: waits, store }]);
    const { runId } = (await call("/api/graphs/approval/run", "POST", { input: {} })).data;
    const running = call("/api/graphs/waits/run", "POST", { input: {}, options: { runId: "slow" } });
    await started.promise;
    for (const reason of ["a\u0000b", "a\ud800"]) {
      expect(await call(`/api/graphs/approval/runs/${runId}/abort`, "POST", { reason })).toMatchObject({ status: 400, data: { error: { code: "InvalidData" } } });
      expect(await call("/api/graphs/waits/runs/slow/abort", "POST", { reason })).toMatchObject({ status: 400, data: { error: { code: "InvalidData" } } });
    }
    expect(await store.get("approval", runId)).toMatchObject({ status: "suspended" });
    go.resolve({});
    expect(await running).toMatchObject({ status: 200, data: { status: "completed" } });
    expect((await call(`/api/graphs/approval/runs/${runId}/abort`, "POST", { reason: "leave" })).status).toBe(204);
    expect(await store.get("approval", runId)).toMatchObject({ status: "cancelled", reason: "leave" });
  });

  it("an abort that arrives before a resumed run starts waits for its start, then cancels it", async () => {
    let claiming!: () => void, release!: () => void;
    const claimed = new Promise<void>((resolve) => { claiming = resolve; });
    const gate = new Promise<void>((resolve) => { release = resolve; });
    class SlowClaim extends MemoryGraphStore {
      override async claim(...args: Parameters<MemoryGraphStore["claim"]>): ReturnType<MemoryGraphStore["claim"]> {
        claiming();
        await gate;
        return super.claim(...args);
      }
    }
    const store = new SlowClaim();
    const { call } = await serve([{ graph: approvalGraph(), store }]);
    const { runId } = (await call("/api/graphs/approval/run", "POST", { input: {} })).data;
    const resumed = call("/api/graphs/approval/run", "POST", { resume: { runId, answers: [{ interrupt: { id: "0:ask" }, value: { ok: true } }] } });
    await claimed;
    // The stored run is still suspended: without waiting, this abort would answer 409.
    const aborted = call(`/api/graphs/approval/runs/${runId}/abort`, "POST", { reason: "too late" });
    await new Promise((resolve) => setTimeout(resolve, 50));
    release();
    expect((await aborted).status).toBe(204);
    expect(await resumed).toMatchObject({ status: 200, data: { runId, status: "cancelled", reason: "too late", error: null } });
    expect(await store.get("approval", runId)).toMatchObject({ status: "cancelled", reason: "too late" });
  });

  it("an abort before a new run is stored answers 404, so a client can retry it", async () => {
    let creating!: () => void, release!: () => void;
    const created = new Promise<void>((resolve) => { creating = resolve; });
    const gate = new Promise<void>((resolve) => { release = resolve; });
    class SlowCreate extends MemoryGraphStore {
      override async create(...args: Parameters<MemoryGraphStore["create"]>): ReturnType<MemoryGraphStore["create"]> {
        creating();
        await gate;
        return super.create(...args);
      }
    }
    const { call } = await serve([{ graph: approvalGraph(), store: new SlowCreate() }]);
    const pending = call("/api/graphs/approval/run", "POST", { input: {}, options: { runId: "early" } });
    await created;
    expect(await call("/api/graphs/approval/runs/early/abort", "POST", {})).toMatchObject({ status: 404, data: { error: { code: "NotFound" } } });
    release();
    expect(await pending).toMatchObject({ status: 200, data: { status: "suspended" } });
  });

  it("an abort that arrives while the run's suspension is stored cancels it", async () => {
    const store = new MemoryGraphStore(), finish = store.finish.bind(store);
    let aborting: Promise<{ status: number }> | undefined;
    const { call } = await serve([{ graph: approvalGraph(), store }]);
    store.finish = async (graphId, runId, version, outcome) => {
      if (outcome.status === "suspended" && !aborting) {
        const read = Promise.withResolvers<void>(), get = store.get.bind(store);
        store.get = async (...args) => { const run = await get(...args); read.resolve(); return run; };
        aborting = call(`/api/graphs/approval/runs/${runId}/abort`, "POST", { reason: "stop" });
        await read.promise;
        store.get = get;
      }
      return finish(graphId, runId, version, outcome);
    };
    const { runId } = (await call("/api/graphs/approval/run", "POST", { input: {} })).data;
    expect((await aborting)!.status).toBe(204);
    expect(await store.get("approval", runId)).toMatchObject({ status: "cancelled", reason: "stop" });
  });

  it("an abort uses the run as it is when it cancels, not as it first read it", async () => {
    const store = new MemoryGraphStore(), get = store.get.bind(store);
    const { call } = await serve([{ graph: approvalGraph(), store }]);
    const { runId } = (await call("/api/graphs/approval/run", "POST", { input: {} })).data;
    // The first read shows the run before it suspended; the second one a version that a resume has replaced.
    let reads = 0;
    store.get = async (...args) => {
      const run = await get(...args);
      reads++;
      if (reads === 1) return { ...run!, status: "running" };
      return reads === 2 ? { ...run!, version: run!.version - 1 } : run;
    };
    expect((await call(`/api/graphs/approval/runs/${runId}/abort`, "POST", { reason: "stop" })).status).toBe(204);
    expect(await get("approval", runId)).toMatchObject({ status: "cancelled", reason: "stop" });
  });

  it("two aborts of a suspended run both answer 204, as two Agent aborts both resolve", async () => {
    const store = new MemoryGraphStore(), claim = store.claim.bind(store);
    const { call } = await serve([{ graph: approvalGraph(), store }]);
    const { runId } = (await call("/api/graphs/approval/run", "POST", { input: {} })).data, path = `/api/graphs/approval/runs/${runId}/abort`;
    let second: Promise<{ status: number }> | undefined;
    store.claim = async (...args) => {
      // Both have read the run as suspended.
      if (!second) { second = call(path, "POST", { reason: "second" }); await new Promise((resolve) => setTimeout(resolve, 50)); }
      return claim(...args);
    };
    expect([(await call(path, "POST", { reason: "first" })).status, (await second)!.status]).toEqual([204, 204]);
    expect(await store.get("approval", runId)).toMatchObject({ status: "cancelled", reason: "first" });
  });

  it("an abort that cancelled a run answers 204, also when the store loses its answer", async () => {
    const store = new MemoryGraphStore(), finish = store.finish.bind(store), get = store.get.bind(store), started = Promise.withResolvers<void>();
    const graph = new Graph({ id: "waits", state: { v: last(z.number().optional()) } })
      .node("a", (_state, ctx) => new Promise((_resolve, reject) => { ctx.signal.addEventListener("abort", () => reject(ctx.signal.reason)); started.resolve(); }))
      .edge("a", END).start("a");
    const { call } = await serve([{ graph, store }]);
    let lost = false;
    store.finish = async (...args) => {
      const run = await finish(...args);
      if (lost) return run;
      lost = true;
      store.get = async () => { store.get = get; throw new Error("database down"); };
      throw new Error("answer lost");
    };
    const running = call("/api/graphs/waits/run", "POST", { input: {}, options: { runId: "r1" } });
    await started.promise;
    expect((await call("/api/graphs/waits/runs/r1/abort", "POST", { reason: "stop" })).status).toBe(204);
    expect(await store.get("waits", "r1")).toMatchObject({ status: "cancelled", reason: "stop" });
    await running;
  });

  it("an abort whose cancel cannot be stored does not answer 204", async () => {
    const store = new MemoryGraphStore(), started = Promise.withResolvers<void>();
    store.finish = async () => { throw new Error("database down"); };
    const graph = new Graph({ id: "waits", state: { v: last(z.number().optional()) } })
      .node("a", (_state, ctx) => new Promise((_resolve, reject) => { ctx.signal.addEventListener("abort", () => reject(ctx.signal.reason)); started.resolve(); }))
      .edge("a", END).start("a");
    const { call } = await serve([{ graph, store }]);
    const running = call("/api/graphs/waits/run", "POST", { input: {}, options: { runId: "r1" } });
    await started.promise;
    expect((await call("/api/graphs/waits/runs/r1/abort", "POST", {})).status).toBe(500);
    expect((await running).status).toBe(500);
    expect(await store.get("waits", "r1")).toMatchObject({ status: "running" });
  });

  it.each(["get", "delete"] as const)("delete stops a resume that claims the suspended run meanwhile (at its %s)", async (at) => {
    const store = new MemoryGraphStore(), started = Promise.withResolvers<void>();
    let observed = false;
    const graph = new Graph({ id: "approval", state: { approved: last(z.boolean().optional()) } })
      .node("ask", (_state, ctx) => ctx.suspend(approval, { amount: 5 }))
      .node("work", (_state, ctx) => new Promise((_resolve, reject) => { ctx.signal.addEventListener("abort", () => { observed = true; reject(ctx.signal.reason); }); started.resolve(); }))
      .edge("ask", "work").edge("work", END).interruption(approval).start("ask");
    const { call } = await serve([{ graph, store }]);
    const { runId } = (await call("/api/graphs/approval/run", "POST", { input: {} })).data, get = store.get.bind(store), remove = store.delete.bind(store);
    let resuming: Promise<unknown> | undefined;
    const resume = async () => {
      if (resuming) return;
      resuming = call("/api/graphs/approval/run", "POST", { resume: { runId, answers: [{ interrupt: { id: "0:ask" }, value: { ok: true } }] } });
      await started.promise;
    };
    // The delete has read the run as suspended when the resume claims it.
    if (at === "get") store.get = async (...args) => { const run = await get(...args); await resume(); return run; };
    else store.delete = async (...args) => { await resume(); return remove(...args); };
    expect((await call(`/api/graphs/approval/runs/${runId}`, "DELETE")).status).toBe(204);
    expect(observed).toBe(true);
    expect(await get("approval", runId)).toBeNull();
    await resuming;
  });

  it("delete stops a running run before removing it", async () => {
    const store = new MemoryGraphStore();
    let observed = false, after = false;
    const graph = new Graph({ id: "waits", state: { v: last(z.number().optional()) } })
      .node("a", (_state, ctx) => new Promise((_resolve, reject) => ctx.signal.addEventListener("abort", () => {
        observed = true;
        // Settles after the abort, as a node that cleans up would; the run must not outlive the delete.
        setTimeout(() => { after = true; reject(ctx.signal.reason); }, 20);
      })))
      .edge("a", END).start("a");
    const { call } = await serve([{ graph, store }]);
    const pending = call("/api/graphs/waits/run", "POST", { input: {} });
    await expect.poll(async () => (await store.list({ graphId: "waits" })).items.length).toBe(1);
    const { runId } = (await store.list({ graphId: "waits" })).items[0]!;
    expect((await call(`/api/graphs/waits/runs/${runId}`, "DELETE")).status).toBe(204);
    expect(observed).toBe(true);
    expect(after).toBe(true);
    expect(await store.get("waits", runId)).toBeNull();
    // The outcome was captured before the delete removed the run.
    expect(await pending).toMatchObject({ status: 200, data: { runId, status: "cancelled", reason: "Graph run deleted", error: null } });
    expect(await store.get("waits", runId)).toBeNull();
  });

  it("run takes a runId, so a retried run is not created twice, and maxSteps for run and resume", async () => {
    const store = new MemoryGraphStore();
    const three = new Graph({ id: "three", state: { log: append(z.string()) } })
      .node("a", () => ({ log: "a" })).node("b", () => ({ log: "b" })).node("c", () => ({ log: "c" }))
      .edge("a", "b").edge("b", "c").edge("c", END).start("a");
    const { call, url } = await serve([{ graph: three, store }, { graph: approvalGraph(), store }]);
    expect(await call("/api/graphs/three/run", "POST", { input: {}, options: { runId: "order-42" } }))
      .toMatchObject({ status: 200, data: { runId: "order-42", status: "completed" } });
    expect(await call("/api/graphs/three/run", "POST", { input: {}, options: { runId: "order-42" } }))
      .toMatchObject({ status: 409, data: { error: { code: "GraphRunConflict" } } });
    expect((await store.list({ graphId: "three" })).items).toHaveLength(1);
    const streamed = await streamEvents(url + "/api/graphs/three/stream", { input: {}, options: { runId: "order-43" } });
    expect(streamed[0]).toMatchObject({ type: "graph.started", runId: "order-43" });
    for (const runId of [".", "", 5, "\ud800"]) expect((await call("/api/graphs/three/run", "POST", { input: {}, options: { runId } })).status).toBe(400);
    // Reaching the limit stops the run, as a limit stops an Agent: 200 with the stopped outcome, not a failure.
    expect(await call("/api/graphs/three/run", "POST", { input: {}, options: { maxSteps: 2 } }))
      .toMatchObject({ status: 200, data: { status: "stopped", reason: "GraphStepLimit", error: null, state: { log: ["a", "b"] } } });
    expect(await call("/api/graphs/three/run", "POST", { input: {}, options: { maxSteps: 0 } }))
      .toMatchObject({ status: 400, data: { error: { code: "GraphInvalid", message: "maxSteps must be a positive integer" } } });
    const { runId } = (await call("/api/graphs/approval/run", "POST", { input: {}, options: { maxSteps: 5 } })).data;
    const resume = { runId, answers: [{ interrupt: { id: "0:ask" }, value: { ok: true } }] };
    expect((await call("/api/graphs/approval/run", "POST", { resume, options: { maxSteps: 1 } })).data)
      .toMatchObject({ status: "stopped", reason: "GraphStepLimit", error: null });
  });

  it("graph errors raised before a run starts answer 4xx with their message", async () => {
    // No edge leaves "a": the graph is only checked when it runs.
    const miswired = new Graph({ id: "miswired", state: { v: last(z.number().optional()) } }).node("a", () => ({ v: 1 })).start("a");
    const { call } = await serve([{ graph: miswired, store: new MemoryGraphStore() }]);
    expect(await call("/api/graphs/miswired/run", "POST", { input: {} }))
      .toMatchObject({ status: 400, data: { error: { code: "GraphInvalid", message: "Node has no outgoing edge: a" } } });
  });

  it("shutdown during /run answers the cancelled outcome and stores the run cancelled", async () => {
    const store = new MemoryGraphStore();
    const graph = new Graph({ id: "waits", state: { v: last(z.number().optional()) } })
      .node("a", (_state, ctx) => new Promise((_resolve, reject) => {
        if (ctx.signal.aborted) reject(ctx.signal.reason);
        ctx.signal.addEventListener("abort", () => reject(ctx.signal.reason));
      }))
      .edge("a", END).start("a");
    const beavory = new Beavory({ graphs: [{ graph, store }] });
    const host = await startServer(beavory);
    hosts.push(host);
    const pending = fetch(host.url + "/api/graphs/waits/run", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ input: {} }) });
    await expect.poll(async () => (await store.list({ graphId: "waits" })).items.length).toBe(1);
    await beavory.shutdown();
    const response = await pending;
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ status: "cancelled", reason: "Beavory is shut down", error: null });
    expect((await store.list({ graphId: "waits" })).items[0]).toMatchObject({ status: "cancelled" });
  });

  it("shutdown during a stream stores the run cancelled without logging an error", async () => {
    const store = new MemoryGraphStore();
    const graph = new Graph({ id: "waits", state: { v: last(z.number().optional()) } })
      .node("a", (_state, ctx) => new Promise((_resolve, reject) => ctx.signal.addEventListener("abort", () => reject(ctx.signal.reason))))
      .edge("a", END).start("a");
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { url, server } = await serve([{ graph, store }]);
    const response = await fetch(url + "/api/graphs/waits/stream", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ input: {} }) });
    const text = response.text();
    await expect.poll(async () => (await store.list({ graphId: "waits" })).items.length).toBe(1);
    await server.shutdown();
    // The adapter closes SSE connections before the runtime cancels runs, so the viewer sees the connection end.
    expect(parseEvents(await text)[0].type).toBe("graph.started");
    expect((await store.list({ graphId: "waits" })).items[0]).toMatchObject({ status: "cancelled" });
    expect(error).not.toHaveBeenCalled();
    error.mockRestore();
  });
});

type Call = (method: string, path: string, body?: unknown) => Promise<{ status: number; type: string; runId: string | null; text: string }>;
/** The same graph flow on every adapter, mounted under a prefix. */
async function exerciseGraphRoutes(call: Call, base: string) {
  const described = await call("GET", base + "/api/graphs/approval");
  expect(described.status, described.text).toBe(200);
  expect(JSON.parse(described.text).links.runs).toBe(base + "/api/graphs/approval/runs");
  const run = JSON.parse((await call("POST", base + "/api/graphs/approval/run", { input: {} })).text);
  expect(run).toMatchObject({ status: "suspended" });
  expect(run).not.toHaveProperty("checkpoint");
  const resumed = await call("POST", base + "/api/graphs/approval/run", { resume: { runId: run.runId, answers: [{ interrupt: { id: run.interrupts[0].id }, value: { ok: true } }] } });
  expect(JSON.parse(resumed.text)).toMatchObject({ status: "completed", state: { approved: true, log: ["yes"] } });
  const streamed = await call("POST", base + "/api/graphs/approval/stream", { input: {} });
  expect(streamed.type).toContain("text/event-stream");
  const events = parseEvents(streamed.text);
  expect(events.map((event) => event.type)).toEqual(["graph.started", "step.start", "graph.suspended"]);
  expect(streamed.text).not.toContain("checkpoint");
  expect(streamed.runId).toBe(events[0].runId);
  const read = await call("GET", `${base}/api/graphs/approval/runs/${events[0].runId}`);
  expect(JSON.parse(read.text)).toMatchObject({ status: "suspended" });
}

describe("graph routes on application adapters", () => {
  const cleanup: (() => Promise<void>)[] = [];
  afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });
  const runtime = () => {
    const beavory = new Beavory({ graphs: [{ graph: approvalGraph(), store: new MemoryGraphStore() }] });
    cleanup.push(() => beavory.shutdown());
    return beavory;
  };

  it("Hono", async () => {
    const { Hono } = await import("hono");
    const { BeavoryServer } = await import("../src/framework/hono.js");
    const app = new Hono();
    const server = new BeavoryServer({ app, beavory: runtime(), prefix: "/beavory" });
    cleanup.push(() => server.shutdown());
    await server.init();
    await exerciseGraphRoutes(async (method, path, body) => {
      const response = await app.request(path, { method, ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }) });
      return { status: response.status, type: response.headers.get("content-type") ?? "", runId: response.headers.get("beavory-run-id"), text: await response.text() };
    }, "/beavory");
  });

  it.each([true, false])("Express (body already parsed: %s)", async (parsed) => {
    const { default: express } = await import("express");
    const { BeavoryServer } = await import("../src/framework/express.js");
    const app = express();
    if (parsed) app.use(express.json());
    const server = new BeavoryServer({ app, beavory: runtime(), prefix: "/beavory" });
    cleanup.push(() => server.shutdown());
    await server.init();
    const listener = app.listen(0, "127.0.0.1");
    await new Promise<void>((resolve) => listener.once("listening", resolve));
    cleanup.push(() => new Promise<void>((resolve) => { listener.closeAllConnections(); listener.close(() => resolve()); }));
    const address = listener.address();
    if (!address || typeof address === "string") throw Error("No port");
    await exerciseGraphRoutes(async (method, path, body) => {
      const response = await fetch(`http://127.0.0.1:${address.port}${path}`, { method, ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }) });
      return { status: response.status, type: response.headers.get("content-type") ?? "", runId: response.headers.get("beavory-run-id"), text: await response.text() };
    }, "/beavory");
  });

  it("Fastify, mounted inside a prefixed plugin", async () => {
    const { default: fastify } = await import("fastify");
    const { BeavoryServer } = await import("../src/framework/fastify.js");
    const app = fastify();
    const beavory = runtime();
    app.register(async (scope) => {
      const server = new BeavoryServer({ app: scope, beavory, prefix: "/beavory" });
      cleanup.push(() => server.shutdown());
      await server.init();
    }, { prefix: "/v1" });
    cleanup.push(() => app.close());
    await app.ready();
    await exerciseGraphRoutes(async (method, path, body) => {
      const response = await app.inject({ method: method as "GET", url: path, ...(body === undefined ? {} : { payload: body as object }) });
      return { status: response.statusCode, type: String(response.headers["content-type"] ?? ""), runId: (response.headers["beavory-run-id"] as string | undefined) ?? null, text: response.body };
    }, "/v1/beavory");
  });
});
