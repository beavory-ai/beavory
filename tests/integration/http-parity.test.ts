import { afterEach, describe, expect, test } from "vitest";
import { Agent, AssistantMessage, Controller, MessageCodec, BeavoryError, createTool, type AgentInput } from "@beavory/core";
import { MockModel, type MockModelScript } from "@beavory/core/testing";
import { BeavoryClient, type StateEvent, type StateStream } from "@beavory/client";
import { z } from "zod";
import { END, Graph, MemoryGraphStore, append, defineNodeInterruption, last as lastValue } from "@beavory/graph";
import { start } from "../../packages/server/test/helpers.js";

/**
 * Spec 10.3: the same scenario run in core and over HTTP ends with equal outcomes once timestamps are set aside and
 * generated ids are compared by the relationships between them.
 */
let server: Awaited<ReturnType<typeof start>>["server"] | undefined;
afterEach(async () => { await server?.shutdown(); server = undefined; });

// Ids first, so an outcome's own thread and stream are #0 and #1.
const OUTCOME_FIELDS = ["threadId", "streamId", "status", "reason", "output", "tools", "usage", "interrupt"] as const;
const ID_KEYS = new Set(["id", "threadId", "streamId", "runId", "graphId", "checkpointId", "toolExecutionId", "toolCallId", "pluginId"]);
const TIMESTAMP_KEYS = new Set(["startedAt", "endedAt", "createdAt", "resolvedAt"]);
const GENERATED_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const OWN_ID = "<own>";
/**
 * Ids of one side of a comparison. A generated id becomes `#n`, numbered by first appearance, so two sides match when
 * the same ids repeat in the same places (an interrupt's streamId is its outcome's, a resume keeps its thread); the
 * side's own Agent or graph id, which differs between fixtures by design, becomes `<own>`; any other id, such as a
 * graph interrupt id or a tool call id, must be equal.
 */
function idLabels(own: string) {
  const generated = new Map<string, string>();
  return (id: string) => id === own ? OWN_ID : GENERATED_ID.test(id) ? generated.get(id) ?? generated.set(id, `#${generated.size}`).get(id)! : id;
}
function normalize(value: unknown, label: (id: string) => string, key?: string): unknown {
  if (Array.isArray(value)) return value.map((item) => normalize(item, label));
  if (value !== null && typeof value === "object")
    return Object.fromEntries(Object.entries(value).map(([name, item]) => [name, normalize(item, label, name)]));
  if (typeof value !== "string" || key === undefined) return value;
  return TIMESTAMP_KEYS.has(key) ? expect.any(String) : ID_KEYS.has(key) ? label(value) : value;
}
/**
 * The client's serialized form of each outcome or final state of one side, with ids labelled across all of them; the
 * wire hides error messages, so errors compare by code. Tools compare without their live-only progress.
 */
function comparable(values: readonly object[], own: string, fields: readonly string[] = OUTCOME_FIELDS) {
  const label = idLabels(own);
  return values.map((value) => {
    const wire = JSON.parse(JSON.stringify(value)) as Record<string, unknown>;
    const code = (error: unknown) => (error as { code: string } | null) && (error as { code: string }).code;
    const tools = (wire.tools as { error: unknown }[] | undefined)?.map((tool) => ({ ...tool, error: code(tool.error), progress: null }));
    return normalize({ ...Object.fromEntries(fields.map((field) => [field, wire[field]])), ...(tools ? { tools } : {}), error: code(wire.error) }, label);
  });
}
async function final(stream: StateStream): Promise<StateEvent> {
  let event: StateEvent | undefined;
  for await (const next of stream) event = next;
  if (!event) throw Error("No state received");
  return event;
}

describe("Agent outcomes are equal in core, from /generate and at the end of /stream", () => {
  const outputSchema = z.object({ n: z.number() });
  // What the client sends for `outputSchema`, posted to the route directly.
  const outputJsonSchema = { type: "object", properties: { n: { type: "number" } }, required: ["n"], additionalProperties: false };
  const ask = createTool({ payloadSchema: z.json(), name: "ask", description: "Ask", inputSchema: z.object({}), responseSchema: z.string(), execute: (_, context) => context.suspend({ question: "Which?" }) });
  // A plugin-class failure is not reported back to the model: it fails the execution.
  const boom = createTool({ name: "boom", description: "Fails", inputSchema: z.object({}), execute: () => { throw new BeavoryError("PluginError", "tool exploded"); } });
  const call = (toolName: string, toolCallId = "call"): MockModelScript => ({ response: { message: MessageCodec.encode(new AssistantMessage([{ type: "tool-call", toolName, toolCallId, arguments: {} }])) } });
  const hold: MockModelScript = { text: "never", gate: new Promise<void>(() => { }) };
  const flaky = createTool({ name: "flaky", description: "Fails and is reported", inputSchema: z.object({}), execute: () => { throw new Error("carrier offline"); } });
  const tools = { ask, boom, flaky };
  let agents = 0;

  type Outcome = { threadId: string | null; streamId: string | null; interrupt: { id: string; threadId: string } | null } & object;
  type Run = (input: AgentInput, signal?: AbortSignal) => Promise<Outcome>;
  /**
   * Runs `scenario` three times, each against its own Agent with `script`: in core, through the client's
   * `generate` (`/generate`) and through the client's `stream` (`/stream`), and returns every step's outcome.
   */
  async function across(script: MockModelScript[], scenario: (run: Run, modelCalls: () => number) => Promise<Outcome[]>) {
    const coreModel = new MockModel(script), servedModel = new MockModel([...script, ...script]);
    const core = new Agent({ id: `parity-core-${++agents}`, model: coreModel, tools });
    const served = new Agent({ id: `parity-served-${agents}`, model: servedModel, tools });
    const coreCalls = () => coreModel.calls.length, servedCalls = () => servedModel.calls.length;
    const host = await start({ agents: [served] }); server = host.server;
    const client = new BeavoryClient({ baseURL: host.url }).getAgent(served.id);
    try {
      const inCore = await scenario((input, signal) => core.generate(input as AgentInput<typeof core>, { outputSchema, ...(signal ? { signal } : {}) }), coreCalls);
      const generated = await scenario((input, signal) => client.generate(input, { outputSchema, ...(signal ? { signal } : {}) }), servedCalls);
      const streamed = await scenario(async (input, signal) => {
        const stream = await client.stream(input, { outputSchema, ...(signal ? { signal } : {}) });
        const { payload: { state } } = await final(stream);
        // The id headers name the execution the final state ends.
        expect([stream.id, stream.threadId]).toEqual([state.streamId, state.threadId]);
        return state;
      }, servedCalls);
      return { inCore, generated, streamed, coreId: core.id, servedId: served.id };
    } finally { await core.shutdown(); }
  }
  function expectParity(runs: Awaited<ReturnType<typeof across>>) {
    const expected = comparable(runs.inCore, runs.coreId);
    expect(comparable(runs.generated, runs.servedId)).toEqual(expected);
    expect(comparable(runs.streamed, runs.servedId)).toEqual(expected);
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
      return [suspended, await run({ resume: { interrupt: suspended.interrupt!, value: "this one" } })];
    });
    const [suspended, resumed] = expectParity(runs);
    expect(suspended).toMatchObject({ status: "suspended", output: null, interrupt: { definitionId: "ask", pluginId: OWN_ID, threadId: "#0", streamId: "#1" }, threadId: "#0", streamId: "#1" });
    // The resume continues the suspended stream.
    expect(resumed).toMatchObject({ status: "completed", output: { n: 1 }, interrupt: null, threadId: "#0", streamId: "#1" });
  });

  test("failed (a tool throws)", async () => {
    const [failed] = expectParity(await across([call("boom")], async (run) => [await run("explode")]));
    expect(failed).toMatchObject({ status: "failed", error: "PluginError" });
  });

  test("a tool's error is listed, its message hidden on the wire", async () => {
    const runs = await across([call("flaky"), { text: '{"n":1}' }], async (run) => [await run("ship")]);
    const [completed] = expectParity(runs);
    expect(completed).toMatchObject({ status: "completed", tools: [{ toolName: "flaky", arguments: {}, status: "failed" }] });
    const errors = [...runs.generated, ...runs.streamed].map((outcome) => (outcome as Outcome & { tools: { error: { message: string } }[] }).tools[0]!.error.message);
    expect(errors).toEqual(["Runtime request failed", "Runtime request failed"]);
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

  test("the client returns the routes' values, with the same relationships between their ids", async () => {
    const echo = createTool({ name: "echo", description: "Echo", inputSchema: z.object({}), execute: () => "echoed" });
    // Generated tool call ids, fresh for each side, so they compare by label: a tool result must name its own call.
    const side = (): MockModelScript[] => [call("echo", crypto.randomUUID()), call("ask", crypto.randomUUID()), { text: '{"n":5}' }];
    const served = new Agent({ id: `parity-served-${++agents}`, model: new MockModel([...side(), ...side()]), tools: { ask, echo } });
    const host = await start({ agents: [served] }); server = host.server;
    const post = async (body: object) => (await fetch(`${host.url}/api/agents/${served.id}/generate`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...body, options: { outputJsonSchema } }),
    })).json() as Promise<Outcome>;
    const waiting = await post({ input: "count" });
    const route = [waiting, await post({ resume: { interrupt: { id: waiting.interrupt!.id, threadId: waiting.interrupt!.threadId }, value: "this one" } })];
    const agent = new BeavoryClient({ baseURL: host.url }).getAgent(served.id);
    const suspended = await agent.generate("count", { outputSchema });
    const client = [suspended, await agent.generate({ resume: { interrupt: suspended.interrupt!, value: "this one" } }, { outputSchema })];
    // One label map per side across both calls, so ids relate across calls as well as within one value.
    const labelled = (values: object[]) => { const label = idLabels(served.id); return values.map((value) => normalize(value, label)); };
    const expected = labelled(route) as { threadId: string; streamId: string; messages: { toolCallId?: string; content: { toolCallId?: string }[] }[] }[];
    expect(labelled(client)).toEqual(expected);
    const [ask1, resumed] = expected;
    const [echoCall, echoResult, askCall] = ask1!.messages;
    expect(echoResult!.toolCallId).toBe(echoCall!.content[0]!.toolCallId);
    expect(askCall!.content[0]!.toolCallId).not.toBe(echoCall!.content[0]!.toolCallId);
    expect(ask1).toMatchObject({ status: "suspended", interrupt: { threadId: ask1!.threadId, streamId: ask1!.streamId, actionRef: { toolName: "ask" } } });
    // The resume continues the suspended stream, whose tool results name their calls in order.
    expect(resumed).toMatchObject({ status: "completed", output: { n: 5 }, threadId: ask1!.threadId, streamId: ask1!.streamId });
    expect(resumed!.messages.flatMap((message) => message.toolCallId ?? []))
      .toEqual([echoCall!.content[0]!.toolCallId, askCall!.content[0]!.toolCallId]);
  });
});

describe("Graph outcomes are equal in core, from /run and in the graph.end event of /stream", () => {
  const approval = defineNodeInterruption({ id: "approve", version: 1, responseSchema: z.object({ ok: z.boolean() }), resolve: (answer) => ({ approved: answer.ok }) });
  const GRAPH_FIELDS = ["runId", "status", "reason", "state", "interrupts"] as const;
  let graphs = 0, waiting = 0;
  /** `mode` picks the path: suspend for approval, throw, throw every other time, or wait until aborted. */
  function review(id: string) {
    let flaky = 0;
    return new Graph({ id, state: { mode: lastValue(z.enum(["ask", "fail", "flaky", "wait", "done"])), approved: lastValue(z.boolean().optional()), log: append(z.string()) } })
      .node("work", async (state, ctx) => {
        if (state.mode === "fail" || (state.mode === "flaky" && flaky++ % 2 === 0)) throw new Error("node exploded");
        if (state.mode === "wait") { waiting++; await new Promise((_resolve, reject) => ctx.signal.addEventListener("abort", () => reject(ctx.signal.reason))); }
        if (state.mode === "ask") return ctx.suspend(approval);
        return { log: "done" };
      })
      .node("approved", (state) => ({ log: `approved:${state.approved}` }))
      .edge("work", "approved").edge("approved", END).interruption(approval).start("work");
  }
  type GraphOutcome = { runId: string; interrupts: readonly { id: string }[] } & object;
  /** What both core and the client take: a new run's input, a resume answering the approval or a recover. */
  type GraphInput =
    | { mode: "ask" | "fail" | "flaky" | "wait" | "done" }
    | { resume: { runId: string; answers: readonly { interrupt: { id: string; definitionId: "approve" }; value: { ok: boolean } }[] } }
    | { recover: { runId: string } };
  type Run = (input: GraphInput, options?: { signal?: AbortSignal; maxSteps?: number }) => Promise<GraphOutcome>;
  async function across(scenario: (run: Run) => Promise<GraphOutcome[]>) {
    const core = review(`parity-core-${++graphs}`), coreStore = new MemoryGraphStore();
    const served = review(`parity-served-${graphs}`);
    const host = await start({ graphs: [{ graph: served, store: new MemoryGraphStore() }] }); server = host.server;
    const client = new BeavoryClient({ baseURL: host.url }).getGraph(served.id);
    const inCore = await scenario((input, options) => core.run(input, { store: coreStore, ...options }));
    const ran = await scenario((input, options) => client.run(input, options));
    const streamed = await scenario(async (input, options) => {
      const events = await client.stream(input, options);
      let outcome: GraphOutcome | undefined;
      for await (const event of events) if (event.type === "graph.end" || event.type === "graph.suspended") outcome = event.outcome;
      // The id header names the run the outcome ends.
      expect(outcome?.runId).toBe(events.runId);
      return outcome!;
    });
    const expected = comparable(inCore, core.id, GRAPH_FIELDS);
    expect(comparable(ran, served.id, GRAPH_FIELDS)).toEqual(expected);
    expect(comparable(streamed, served.id, GRAPH_FIELDS)).toEqual(expected);
    return expected;
  }

  test("completed", async () => {
    const [completed] = await across(async (run) => [await run({ mode: "done" })]);
    expect(completed).toMatchObject({ status: "completed", state: { log: ["done", "approved:undefined"] }, error: null });
  });

  test("suspended, then resumed", async () => {
    const [suspended, resumed] = await across(async (run) => {
      const waiting = await run({ mode: "ask" });
      return [waiting, await run({ resume: { runId: waiting.runId, answers: [{ interrupt: { id: waiting.interrupts[0]!.id, definitionId: "approve" }, value: { ok: true } }] } })];
    });
    // A graph interrupt id is deterministic, so both sides must name it the same; the resume continues the same run.
    expect(suspended).toMatchObject({ status: "suspended", interrupts: [{ id: "0:work", definitionId: "approve" }], runId: "#0" });
    expect(resumed).toMatchObject({ status: "completed", state: { approved: true, log: ["approved:true"] }, interrupts: [], runId: "#0" });
  });

  test("failed (a node throws)", async () => {
    const [failed] = await across(async (run) => [await run({ mode: "fail" })]);
    expect(failed).toMatchObject({ status: "failed", reason: "GraphNodeFailed", error: "GraphNodeFailed" });
  });

  test("failed, then retried with recover", async () => {
    const [failed, recovered] = await across(async (run) => {
      const first = await run({ mode: "flaky" });
      return [first, await run({ recover: { runId: first.runId } })];
    });
    expect(failed).toMatchObject({ status: "failed", reason: "GraphNodeFailed", runId: "#0" });
    expect(recovered).toMatchObject({ status: "completed", reason: null, error: null, state: { log: ["done", "approved:undefined"] }, runId: "#0" });
  });

  test("stopped (step limit), as an Agent stops at a limit", async () => {
    const [stopped] = await across(async (run) => [await run({ mode: "done" }, { maxSteps: 1 })]);
    expect(stopped).toMatchObject({ status: "stopped", reason: "GraphStepLimit", error: null, state: { log: ["done"] } });
  });

  test("cancelled (signal)", async () => {
    const [cancelled] = await across(async (run) => {
      const control = new AbortController(), before = waiting;
      const running = run({ mode: "wait" }, { signal: control.signal });
      // Abort once the node runs, so every side cancels a running run.
      await expect.poll(() => waiting).toBeGreaterThan(before);
      control.abort("user left");
      return [await running];
    });
    // As an Agent's cancelled outcome: the reason, and no error.
    expect(cancelled).toMatchObject({ status: "cancelled", reason: "user left", error: null });
  });

  test("the client returns the route's values, with the same relationships between their ids", async () => {
    const served = review(`parity-served-${++graphs}`);
    const host = await start({ graphs: [{ graph: served, store: new MemoryGraphStore() }] }); server = host.server;
    const post = async (body: object) => (await fetch(`${host.url}/api/graphs/${served.id}/run`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...body, options: {} }),
    })).json() as Promise<GraphOutcome>;
    const answer = (waiting: GraphOutcome) => ({ resume: { runId: waiting.runId, answers: [{ interrupt: { id: waiting.interrupts[0]!.id, definitionId: "approve" as const }, value: { ok: true } }] } });
    const waiting = await post({ input: { mode: "ask" } });
    // The route takes an answer's interrupt as exactly { id }.
    const route = [waiting, await post({ resume: { runId: waiting.runId, answers: [{ interrupt: { id: waiting.interrupts[0]!.id }, value: { ok: true } }] } }), await post({ input: { mode: "done" } })];
    const graph = new BeavoryClient({ baseURL: host.url }).getGraph(served.id);
    const suspended = await graph.run({ mode: "ask" });
    const client = [suspended, await graph.run(answer(suspended)), await graph.run({ mode: "done" })];
    // One label map per side across all calls: the resume names the suspended run, the next run is another one.
    const labelled = (values: object[]) => { const label = idLabels(served.id); return values.map((value) => normalize(value, label)); };
    expect(labelled(client)).toEqual(labelled(route));
    expect(labelled(route)).toMatchObject([
      { graphId: OWN_ID, runId: "#0", status: "suspended", interrupts: [{ id: "0:work" }] },
      { graphId: OWN_ID, runId: "#0", status: "completed", state: { approved: true } },
      { graphId: OWN_ID, runId: "#1", status: "completed", state: { log: ["done", "approved:undefined"] } },
    ]);
  });
});

test("a Session follow-up with outputSchema ends with the same output in its state and its stream record", async () => {
  const outputSchema = z.object({ answer: z.string() });
  const agent = new Agent({ id: "parity-session", model: new MockModel([{ text: '{"answer":"yes"}' }]) });
  const host = await start({ controllers: [new Controller({ id: "parity-session", agent })] }); server = host.server;
  const session = await new BeavoryClient({ baseURL: host.url }).getAgent(agent.id).sessions.create();
  const thread = await session.thread.create();
  const control = new AbortController();
  try {
    const states = await session.state.stream({ signal: control.signal });
    const receipt = await session.followUp("question", { outputSchema });
    expect(receipt).toMatchObject({ threadId: thread.id, streamId: expect.any(String) });
    let state: StateEvent["payload"]["state"] | undefined;
    for await (const event of states) if ((state = event.payload.state).status === "completed" && state.streamId === receipt.streamId) break;
    expect(state?.output).toEqual({ answer: "yes" });
    expect((await thread.getStream(receipt.streamId)).output).toEqual(state!.output);
  } finally { control.abort(); await session.dispose(); }
});
