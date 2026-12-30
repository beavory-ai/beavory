import { afterEach, describe, expect, test, vi } from "vitest";
import { z } from "zod";
import { Agent, Controller, MemoryStorage, createTool } from "@beavory/core";
import { MockModel } from "@beavory/core/testing";
import { BeavoryClient } from "@beavory/client";
import { END, Graph, defineNodeInterruption, last } from "@beavory/graph";
import { MemoryGraphStore } from "../../packages/graph/src/memory-store.js";
import { stored } from "../../packages/graph/test/stored.js";
import { start } from "../../packages/server/test/helpers.js";

/**
 * The client's signal over HTTP follows core's rule in every window: it stops what the call runs, and never ends a
 * question. Each step stops at a gate, so nothing here depends on how fast a request travels.
 */
type Method = "value" | "stream";
/** `asking`: the write that stores the question. `continuing`: the read before a continuation takes the execution over. */
type Moment = "asking" | "continuing";
interface Result { status: string; reason: string | null }
/** Holds one step until `open()`; `reached` resolves once it waits. */
function gate() {
  const reached = Promise.withResolvers<void>(), opened = Promise.withResolvers<void>();
  return { reached: reached.promise, open: opened.resolve, async pass() { reached.resolve(); await opened.promise; } };
}
type Gate = ReturnType<typeof gate>;

let shutdown: (() => Promise<void>) | undefined;
afterEach(async () => { await shutdown?.(); shutdown = undefined; });

/** The client's requests: `call` holds the next call before it is sent or once it is answered, and `aborts` lists what the signal's abort route answered. */
function network() {
  const aborts: number[] = [];
  const holds: { call?: { gate: Gate; answered: boolean } } = {};
  const fetcher: typeof fetch = async (url, init) => {
    const path = new URL(String(url)).pathname, isCall = /\/(generate|run|stream)$/.test(path);
    const hold = isCall ? holds.call : undefined;
    if (isCall) holds.call = undefined;
    if (hold && !hold.answered) await hold.gate.pass();
    const response = await fetch(url, init);
    if (hold?.answered) await hold.gate.pass();
    if (/\/calls\/[^/]+\/abort$/.test(path)) aborts.push(response.status);
    return response;
  };
  return { aborts, holds, fetcher };
}

async function agentSide() {
  const gates: Partial<Record<Moment, Gate>> = {}, net = network(), backend = await new MemoryStorage().state();
  const pass = async (moment: Moment) => { const held = gates[moment]; delete gates[moment]; await held?.pass(); };
  const commit = backend.commits.commit.bind(backend.commits), read = backend.threads.get.bind(backend.threads);
  backend.commits.commit = async (batch, lease) => { if (batch.checkpoint.cause === "Suspended") await pass("asking"); return commit(batch, lease); };
  backend.threads.get = async (...args) => { await pass("continuing"); return read(...args); };
  const ask = createTool({
    name: "ask", description: "Ask", inputSchema: z.object({}), payloadSchema: z.json(), responseSchema: z.string(),
    execute: (_input, context) => context.suspend({}), resume: (answer) => answer,
  });
  const model = new MockModel([{ toolCalls: [{ name: "ask", input: {} }] }, { text: "done" }]);
  const agent = new Agent({ id: "a", model, tools: { ask } });
  const host = await start({ controllers: [new Controller({ id: "c", agent, storage: { state: async () => backend } })] });
  shutdown = () => host.server.shutdown();
  const client = new BeavoryClient({ baseURL: host.url, fetch: net.fetcher }).getAgent("a");
  const thread = async () => (await backend.threads.page({})).items[0]!;
  let streamId: string | null = null;
  const stored = async () => { streamId ??= (await thread())?.activeStreamId ?? null; return (streamId && await backend.executions.get("streams", streamId)) || undefined; };
  const call = async (method: Method, input: any, signal?: AbortSignal): Promise<Result> => {
    let result: any;
    if (method === "value") result = await client.generate(input, { signal });
    else for await (const { payload: { state } } of await client.stream(input, { signal })) result = state;
    return result;
  };
  return {
    ...net, gates, client,
    begin: (method: Method, signal?: AbortSignal) => call(method, "question", signal),
    async answer(method: Method, signal?: AbortSignal) {
      const { items: [interrupt] } = await backend.executions.page("interrupts", (await thread()).id, {});
      return call(method, { resume: { interrupt: { id: interrupt!.id, threadId: interrupt!.threadId }, value: "yes" } }, signal);
    },
    explicitAbort: async () => client.abort((await stored())!.id, { reason: "given up" }),
    stored,
  };
}

async function graphSide() {
  const gates: Partial<Record<Moment, Gate>> = {}, net = network(), store = new MemoryGraphStore();
  const pass = async (moment: Moment) => { const held = gates[moment]; delete gates[moment]; await held?.pass(); };
  const finish = store.finish.bind(store), read = store.get.bind(store);
  store.finish = async (graphId, runId, version, outcome) => { if (outcome.status === "suspended") await pass("asking"); return finish(graphId, runId, version, outcome); };
  store.get = async (...args) => { await pass("continuing"); return read(...args); };
  const approval = defineNodeInterruption({ id: "approve", version: 1, responseSchema: z.boolean(), resolve: (approved) => ({ approved }) });
  const graph = new Graph({ id: "g", state: { approved: last(z.boolean().optional()) } })
    .node("ask", (_state, ctx) => ctx.suspend(approval)).edge("ask", END).interruption(approval).start("ask");
  const host = await start({ graphs: [stored(graph, store)] });
  shutdown = () => host.server.shutdown();
  const client = new BeavoryClient({ baseURL: host.url, fetch: net.fetcher }).getGraph("g");
  const call = async (method: Method, input: any, signal?: AbortSignal, options: object = {}): Promise<Result> => {
    if (method === "value") return client.run(input, { ...options, signal }) as Promise<Result>;
    let result: any;
    for await (const event of await client.stream(input, { ...options, signal })) if ("outcome" in event) result = event.outcome;
    return result;
  };
  return {
    ...net, gates, client,
    begin: (method: Method, signal?: AbortSignal) => call(method, {}, signal, { runId: "r" }),
    answer: (method: Method, signal?: AbortSignal) => call(method, { resume: { runId: "r", answers: [{ interrupt: { id: "0:ask" }, value: true }] } }, signal),
    explicitAbort: () => client.runs.get("r").abort({ reason: "given up" }),
    stored: async () => (await read("g", "r")) ?? undefined,
  };
}

const sides = { Agent: agentSide, Graph: graphSide };
const MATRIX = (["Agent", "Graph"] as const).flatMap((kind) => (["value", "stream"] as const).map((method) => ({ kind, method })));

describe.each(MATRIX)("a client's signal never ends a question ($kind, $method)", ({ kind, method }) => {
  test("aborted while the question is being stored: the call answers it, and it can be answered", async () => {
    const side = await sides[kind](), control = new AbortController(), asking = side.gates.asking = gate();
    const call = side.begin(method, control.signal);
    await asking.reached;
    control.abort("timeout");
    await vi.waitFor(() => expect(side.aborts).toEqual([204]));
    asking.open();
    expect(await call).toMatchObject({ status: "suspended" });
    expect(await side.stored()).toMatchObject({ status: "suspended" });
    expect(await side.answer(method)).toMatchObject({ status: "completed" });
  });

  test("aborted once the server has ended the call, before the client has its answer", async () => {
    const side = await sides[kind](), control = new AbortController(), answered = gate();
    side.holds.call = { gate: answered, answered: true };
    const call = side.begin(method, control.signal);
    await answered.reached;
    // A stream is answered before it ends.
    await vi.waitFor(async () => expect(await side.stored()).toMatchObject({ status: "suspended" }));
    control.abort("timeout");
    await vi.waitFor(() => expect(side.aborts).not.toEqual([]));
    answered.open();
    expect(await call).toMatchObject({ status: "suspended" });
    expect(await side.answer(method)).toMatchObject({ status: "completed" });
  });

  test("aborted before a resume has started: the call rejects with the reason and the question stays", async () => {
    const side = await sides[kind]();
    await side.begin(method);
    const control = new AbortController(), continuing = side.gates.continuing = gate();
    const call = side.answer(method, control.signal);
    await continuing.reached;
    control.abort("timeout");
    await vi.waitFor(() => expect(side.aborts).toEqual([204]));
    continuing.open();
    await expect(call).rejects.toBe("timeout");
    expect(await side.stored()).toMatchObject({ status: "suspended" });
    expect(await side.answer(method)).toMatchObject({ status: "completed" });
  });

  test("aborted before a resume reaches the server, which it never does: nothing is ended", async () => {
    const side = await sides[kind]();
    await side.begin(method);
    const control = new AbortController(), sent = gate();
    side.holds.call = { gate: { ...sent, async pass() { await sent.pass(); throw new Error("connection lost"); } }, answered: false };
    const call = side.answer(method, control.signal);
    await sent.reached;
    control.abort("timeout");
    await vi.waitFor(() => expect(side.aborts.length).toBeGreaterThan(1));
    expect(new Set(side.aborts)).toEqual(new Set([404]));
    expect(await side.stored()).toMatchObject({ status: "suspended" });
    sent.open();
    await expect(call).rejects.toThrow("connection lost");
    expect(await side.answer(method)).toMatchObject({ status: "completed" });
  });

  test("does not stop a later call that answers the same question", async () => {
    const side = await sides[kind](), control = new AbortController(), answered = gate();
    side.holds.call = { gate: answered, answered: true };
    const first = side.begin("value", control.signal);
    await answered.reached;
    const continuing = side.gates.continuing = gate(), second = side.answer(method, new AbortController().signal);
    await continuing.reached;
    control.abort("timeout of the first call");
    await vi.waitFor(() => expect(side.aborts).toContain(404));
    answered.open();
    continuing.open();
    expect(await second).toMatchObject({ status: "completed" });
    expect(await first).toMatchObject({ status: "suspended" });
    expect(side.aborts).not.toContain(204);
  });

  test("an explicit abort still ends it, also while it is being stored", async () => {
    const side = await sides[kind](), asking = side.gates.asking = gate();
    const call = side.begin(method, new AbortController().signal);
    await asking.reached;
    const aborting = side.explicitAbort();
    await new Promise((resolve) => setTimeout(resolve, 20));
    asking.open();
    await aborting;
    await call;
    expect(await side.stored()).toMatchObject({ status: "cancelled", reason: "given up" });
  });
});
