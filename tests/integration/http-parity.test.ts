import { afterEach, describe, expect, test } from "vitest";
import { Agent, AssistantMessage, Controller, MessageCodec, TessarError, defineTool, type AgentInput } from "@tessar/core";
import { ScriptedProvider, type ModelScript } from "@tessar/core/testing";
import { TessarClient, type StateEvent, type StateStream } from "@tessar/client";
import { z } from "zod";
import { END, Graph, MemoryGraphStore, append, defineNodeInterruption, last as lastValue } from "@tessar/graph";
import { start } from "../../packages/server/test/helpers.js";

/** Spec 10.3: the same scenario run in core and over HTTP ends with equal outcomes once ids and timestamps are set aside. */
let server: Awaited<ReturnType<typeof start>>["server"] | undefined;
afterEach(async () => { await server?.shutdown(); server = undefined; });

const OUTCOME_FIELDS = ["status", "reason", "output", "usage", "interrupt"] as const;
/** Ids and timestamps differ between two fixtures; Agent ids (a tool interrupt's pluginId) and Graph ids are process-unique, so they differ too. */
const VOLATILE_KEYS = new Set([
  "id", "threadId", "streamId", "runId", "graphId", "checkpointId", "toolExecutionId", "pluginId",
  "startedAt", "endedAt", "createdAt", "resolvedAt",
]);
function normalize(value: unknown, key?: string): unknown {
  if (Array.isArray(value)) return value.map((item) => normalize(item));
  if (value !== null && typeof value === "object")
    return Object.fromEntries(Object.entries(value).map(([name, item]) => [name, normalize(item, name)]));
  return typeof value === "string" && key !== undefined && VOLATILE_KEYS.has(key) ? expect.any(String) : value;
}
/** The client's serialized form of an outcome or a final state; the wire hides error messages, so errors compare by code. */
function comparable(value: object, fields: readonly string[] = OUTCOME_FIELDS) {
  const wire = JSON.parse(JSON.stringify(value)) as Record<string, unknown>;
  const error = wire.error as { code: string } | null;
  return normalize({ ...Object.fromEntries(fields.map((field) => [field, wire[field]])), error: error && error.code });
}
async function final(stream: StateStream): Promise<StateEvent> {
  let event: StateEvent | undefined;
  for await (const next of stream) event = next;
  if (!event) throw Error("No state received");
  return event;
}

describe("Agent outcomes are equal in core, from /generate and at the end of /stream", () => {
  const outputSchema = z.object({ n: z.number() });
  // The JSON Schema form of `outputSchema`, inside the subset accepted over HTTP.
  const outputJsonSchema = { type: "object", properties: { n: { type: "number" } }, required: ["n"], additionalProperties: false };
  const ask = defineTool({ payloadSchema: z.json(), name: "ask", description: "Ask", inputSchema: z.object({}), responseSchema: z.string(), execute: (_, context) => context.suspend({ question: "Which?" }) });
  // A plugin-class failure is not reported back to the model: it fails the execution.
  const boom = defineTool({ name: "boom", description: "Fails", inputSchema: z.object({}), execute: () => { throw new TessarError("PluginError", "tool exploded"); } });
  const call = (toolName: string): ModelScript => ({ response: { message: MessageCodec.encode(new AssistantMessage([{ type: "tool-call", toolName, toolCallId: "call", arguments: {} }])) } });
  const hold: ModelScript = { text: "never", gate: new Promise<void>(() => { }) };
  const tools = { ask, boom };
  let agents = 0;

  type Outcome = { threadId: string | null; streamId: string | null; interrupt: unknown } & object;
  type Run = (input: AgentInput, signal?: AbortSignal) => Promise<Outcome>;
  /**
   * Runs `scenario` three times, each against its own Agent with `script`: in core, through the client's
   * `generate` (`/generate`) and through the client's `stream` (`/stream`), and returns every step's outcome.
   */
  async function across(script: ModelScript[], scenario: (run: Run, modelCalls: () => number) => Promise<Outcome[]>) {
    const coreModel = new ScriptedProvider(script), servedModel = new ScriptedProvider([...script, ...script]);
    const core = new Agent({ id: `parity-core-${++agents}`, model: coreModel, tools });
    const served = new Agent({ id: `parity-served-${agents}`, model: servedModel, tools });
    const coreCalls = () => coreModel.calls.length, servedCalls = () => servedModel.calls.length;
    const host = await start({ agents: [served] }); server = host.server;
    const client = new TessarClient({ baseURL: host.url }).getAgent(served.id);
    try {
      const inCore = await scenario((input, signal) => core.generate(input as AgentInput<typeof core>, { outputSchema, ...(signal ? { signal } : {}) }), coreCalls);
      const generated = await scenario((input, signal) => client.generate(input, { outputJsonSchema, ...(signal ? { signal } : {}) }), servedCalls);
      const streamed = await scenario(async (input, signal) => {
        const stream = await client.stream(input, { outputJsonSchema, ...(signal ? { signal } : {}) });
        const { payload: { state } } = await final(stream);
        // The id headers name the execution the final state ends.
        expect([stream.id, stream.threadId]).toEqual([state.streamId, state.threadId]);
        return state;
      }, servedCalls);
      return { inCore, generated, streamed };
    } finally { await core.shutdown(); }
  }
  function expectParity(runs: Awaited<ReturnType<typeof across>>) {
    const expected = runs.inCore.map((outcome) => comparable(outcome));
    expect(runs.generated.map((outcome) => comparable(outcome))).toEqual(expected);
    expect(runs.streamed.map((outcome) => comparable(outcome))).toEqual(expected);
    return expected;
  }

  test("completed", async () => {
    const [completed] = expectParity(await across([{ text: '{"n":3}' }], async (run) => [await run("count")]));
    expect(completed).toMatchObject({ status: "completed", output: { n: 3 }, error: null });
  });

  test("suspended, then resumed", async () => {
    const runs = await across([call("ask"), { text: '{"n":1}' }], async (run) => {
      const suspended = await run("ask");
      // Each side resumes with the interrupt its own call answered.
      return [suspended, await run({ resume: { interrupt: suspended.interrupt as never, value: "this one" } })];
    });
    const [suspended, resumed] = expectParity(runs);
    expect(suspended).toMatchObject({ status: "suspended", output: null, interrupt: { definitionId: expect.any(String) } });
    expect(resumed).toMatchObject({ status: "completed", output: { n: 1 }, interrupt: null });
  });

  test("failed (a tool throws)", async () => {
    const [failed] = expectParity(await across([call("boom")], async (run) => [await run("explode")]));
    expect(failed).toMatchObject({ status: "failed", error: "PluginError" });
  });

  test("cancelled (signal)", async () => {
    const runs = await across([hold], async (run, modelCalls) => {
      const control = new AbortController(), before = modelCalls();
      const running = run("wait", control.signal);
      // Abort once the model was called, so every side cancels a running execution.
      await expect.poll(modelCalls).toBeGreaterThan(before);
      control.abort("user left");
      return [await running];
    });
    const [cancelled] = expectParity(runs);
    expect(cancelled).toMatchObject({ status: "cancelled", reason: "user left" });
  });

  test("the client returns the routes' values", async () => {
    const served = new Agent({ id: `parity-served-${++agents}`, model: new ScriptedProvider([{ text: '{"n":5}' }, { text: '{"n":5}' }]) });
    const host = await start({ agents: [served] }); server = host.server;
    const response = await fetch(`${host.url}/api/agents/${served.id}/generate`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ input: "count", options: { outputJsonSchema } }),
    });
    const route = await response.json() as object;
    const client = await new TessarClient({ baseURL: host.url }).getAgent(served.id).generate("count", { outputJsonSchema });
    expect(normalize(client)).toEqual(normalize(route));
    expect(route).toMatchObject({ status: "completed", output: { n: 5 } });
  });
});

describe("Graph outcomes are equal in core, from /run and in the graph.end event of /stream", () => {
  const approval = defineNodeInterruption({ id: "approve", version: 1, responseSchema: z.object({ ok: z.boolean() }), resolve: (answer) => ({ approved: answer.ok }) });
  const GRAPH_FIELDS = ["status", "state", "interrupts"] as const;
  let graphs = 0, waiting = 0;
  /** `mode` picks the path: suspend for approval, throw, or wait until aborted. */
  function review(id: string) {
    return new Graph({ id, state: { mode: lastValue(z.enum(["ask", "fail", "wait", "done"])), approved: lastValue(z.boolean().optional()), log: append(z.string()) } })
      .node("work", async (state, ctx) => {
        if (state.mode === "fail") throw new Error("node exploded");
        if (state.mode === "wait") { waiting++; await new Promise((_resolve, reject) => ctx.signal.addEventListener("abort", () => reject(ctx.signal.reason))); }
        if (state.mode === "ask") return ctx.suspend(approval);
        return { log: "done" };
      })
      .node("approved", (state) => ({ log: `approved:${state.approved}` }))
      .edge("work", "approved").edge("approved", END).interruption(approval).start("work");
  }
  type GraphOutcome = { runId: string; interrupts: readonly unknown[] } & object;
  type Run = (input: object, signal?: AbortSignal) => Promise<GraphOutcome>;
  async function across(scenario: (run: Run) => Promise<GraphOutcome[]>) {
    const core = review(`parity-core-${++graphs}`), coreStore = new MemoryGraphStore();
    const served = review(`parity-served-${graphs}`);
    const host = await start({ graphs: [{ graph: served, store: new MemoryGraphStore() }] }); server = host.server;
    const client = new TessarClient({ baseURL: host.url }).getGraph(served.id);
    const inCore = await scenario((input, signal) => core.run(input as never, { store: coreStore, ...(signal ? { signal } : {}) }));
    // Scenario inputs are untyped here; the typed client is pinned by the type tests and fixtures.
    const ran = await scenario((input, signal) => client.run(input as never, (signal ? { signal } : {}) as never));
    const streamed = await scenario(async (input, signal) => {
      const events = await client.stream(input as never, (signal ? { signal } : {}) as never);
      let outcome: GraphOutcome | undefined;
      for await (const event of events) if (event.type === "graph.end" || event.type === "graph.suspended") outcome = event.outcome;
      // The id header names the run the outcome ends.
      expect(outcome?.runId).toBe(events.runId);
      return outcome!;
    });
    const expected = inCore.map((outcome) => comparable(outcome, GRAPH_FIELDS));
    expect(ran.map((outcome) => comparable(outcome, GRAPH_FIELDS))).toEqual(expected);
    expect(streamed.map((outcome) => comparable(outcome, GRAPH_FIELDS))).toEqual(expected);
    return expected;
  }

  test("completed", async () => {
    const [completed] = await across(async (run) => [await run({ mode: "done" })]);
    expect(completed).toMatchObject({ status: "completed", state: { log: ["done", "approved:undefined"] }, error: null });
  });

  test("suspended, then resumed", async () => {
    const [suspended, resumed] = await across(async (run) => {
      const waiting = await run({ mode: "ask" });
      return [waiting, await run({ resume: { runId: waiting.runId, answers: [{ interrupt: waiting.interrupts[0], value: { ok: true } }] } })];
    });
    expect(suspended).toMatchObject({ status: "suspended", interrupts: [{ definitionId: "approve" }] });
    expect(resumed).toMatchObject({ status: "completed", state: { approved: true, log: ["approved:true"] }, interrupts: [] });
  });

  test("failed (a node throws)", async () => {
    const [failed] = await across(async (run) => [await run({ mode: "fail" })]);
    expect(failed).toMatchObject({ status: "failed", error: "GraphNodeFailed" });
  });

  test("cancelled (signal)", async () => {
    const [cancelled] = await across(async (run) => {
      const control = new AbortController(), before = waiting;
      const running = run({ mode: "wait" }, control.signal);
      // Abort once the node runs, so every side cancels a running run.
      await expect.poll(() => waiting).toBeGreaterThan(before);
      control.abort("user left");
      return [await running];
    });
    expect(cancelled).toMatchObject({ status: "cancelled", error: "Cancelled" });
  });

  test("the client returns the route's value", async () => {
    const served = review(`parity-served-${++graphs}`);
    const host = await start({ graphs: [{ graph: served, store: new MemoryGraphStore() }] }); server = host.server;
    const response = await fetch(`${host.url}/api/graphs/${served.id}/run`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ input: { mode: "done" }, options: {} }),
    });
    const route = await response.json() as object;
    const client = await new TessarClient({ baseURL: host.url }).getGraph(served.id).run({ mode: "done" });
    expect(normalize(client)).toEqual(normalize(route));
    expect(route).toMatchObject({ status: "completed" });
  });
});

test("a Session follow-up with outputJsonSchema ends with the same output in its state and its stream record", async () => {
  const outputJsonSchema = { type: "object", properties: { answer: { type: "string" } }, required: ["answer"], additionalProperties: false };
  const agent = new Agent({ id: "parity-session", model: new ScriptedProvider([{ text: '{"answer":"yes"}' }]) });
  const host = await start({ controllers: [new Controller({ id: "parity-session", agent })] }); server = host.server;
  const session = await new TessarClient({ baseURL: host.url }).getAgent(agent.id).sessions.create();
  const thread = await session.thread.create();
  const control = new AbortController();
  try {
    const states = await session.state.stream({ signal: control.signal });
    const receipt = await session.followUp("question", { outputJsonSchema });
    expect(receipt).toMatchObject({ threadId: thread.id, streamId: expect.any(String) });
    let state: StateEvent["payload"]["state"] | undefined;
    for await (const event of states) if ((state = event.payload.state).status === "completed" && state.streamId === receipt.streamId) break;
    expect(state?.output).toEqual({ answer: "yes" });
    expect((await thread.getStream(receipt.streamId)).output).toEqual(state!.output);
  } finally { control.abort(); await session.dispose(); }
});
