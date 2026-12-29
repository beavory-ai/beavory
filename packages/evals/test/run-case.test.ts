import { Agent, Controller, createTool, defineInterruption, tool as toolHooks, context as contextHooks, type JsonValue, type ModelAdapter, type Plugin, type Tool } from "@beavory/core";
import { MockModel, type MockModelScript } from "@beavory/core/testing";
import { CodeModePlugin, createRunCode } from "@beavory/code-mode";
import { expect, it, vi } from "vitest";
import { z } from "zod";
import { runCase } from "../src/run-case.js";
import { defineScorer } from "../src/scorer.js";
import type { EvalCase, EvalReplay } from "../src/types.js";

let ids = 0;
const refund = { tool: "refund", arguments: { order: 1 } };
const lookUp = { tool: "look_up", arguments: { order: 1 } };
const CALL: MockModelScript[] = [{ toolCalls: [{ name: "refund", input: { order: 1 } }], usage: { inputTokens: 10 } }, { text: "Refunded 1", usage: { inputTokens: 20 } }];
/** Two calls in one answer, then the text. */
const BOTH: MockModelScript[] = [{ toolCalls: [{ name: "look_up", input: { order: 1 } }, { name: "refund", input: { order: 1 } }] }, { text: "Refunded 1" }];
const counted = (name: string, result: () => unknown = () => ({ real: name }), more: object = {}) => {
  const execute = vi.fn(result);
  return { execute, tool: createTool({ name, description: name, inputSchema: z.object({ order: z.number() }), ...more, execute: execute as () => JsonValue }) as unknown as Tool };
};
const agentOf = (scripts: MockModelScript[], tools: Tool[], more: object = {}) => {
  const model = new MockModel(scripts);
  return { model, agent: new Agent({ id: `support-${++ids}`, model, tools: Object.fromEntries(tools.map((tool) => [tool.name, tool])), ...more }) as Agent<any, any, any> };
};
const withPlugins = async (agent: Agent<any, any, any>, ...plugins: Plugin[]) => {
  const controller = new Controller({ id: `desk-${++ids}`, agent, plugins });
  await controller.initialize();
  return controller;
};
const plugin = (setup: Plugin["setup"]): Plugin => ({ id: "guard", setup });
type Options = Partial<Omit<Parameters<typeof runCase>[0], "agent" | "evalCase">> & { evalCase?: Partial<EvalCase> };
const run = (agent: Agent<any, any, any>, { evalCase = {}, ...options }: Options = {}) => runCase({
  agent, realTools: new Set(), scorers: [], scope: {}, replay: null, signal: new AbortController().signal, ...options,
  evalCase: {
    id: "c1", datasetId: "d1", scope: {}, input: "Refund order 1", context: null, toolResults: [], approvals: [], expected: {}, metadata: null, createdAt: "", updatedAt: "", ...evalCase,
  },
});

it("answers a tool with its saved result and never runs it", async () => {
  const real = counted("refund"), { agent } = agentOf(CALL, [real.tool]);
  const { result, replay } = await run(agent, { evalCase: { toolResults: [{ ...refund, output: { ok: true } }], expected: { calls: [refund], includes: ["refunded"] } } });
  expect(result).toMatchObject({
    caseId: "c1", status: "passed", text: "Refunded 1", waitingFor: [], error: null, checks: [{ passed: true }, { passed: true }],
    tools: [{ toolName: "refund", arguments: { order: 1 }, status: "succeeded", output: { ok: true }, error: null, real: false }], case: { input: "Refund order 1" },
    usage: { metrics: { inputTokens: { knownTotal: 30 } } },
  });
  expect(result.messages!.map(({ role }) => role)).toEqual(["assistant", "tool", "assistant"]);
  expect(replay).toBeNull();
  expect(real.execute).not.toHaveBeenCalled();
});

it("never runs the tools of a plugin or of Code Mode", async () => {
  const own = counted("refund"), inner = counted("look_up");
  const { agent } = agentOf([...CALL.slice(0, 1), { toolCalls: [{ name: "codemode", input: { code: "return await shop.look_up({ order: 1 });" } }] }, { text: "Done" }], []);
  const controller = await withPlugins(agent, plugin((setup) => { setup.tools.register(own.tool); }), new CodeModePlugin({ tools: { shop: [inner.tool] } }));
  const { result } = await run(agent, { evalCase: { toolResults: [{ ...refund, output: 1 }, { ...lookUp, tool: "shop.look_up", output: "found" }], expected: { calls: [refund, { tool: "shop.look_up" }] } } });
  expect(result).toMatchObject({ status: "passed", tools: [{ toolName: "refund" }, { toolName: "codemode", output: { result: "found" } }, { toolName: "shop.look_up", output: "found", real: false }] });
  expect([own.execute.mock.calls.length, inner.execute.mock.calls.length]).toEqual([0, 0]);
  await controller.dispose();
});

it("runs a tool named as real as often as it is called", async () => {
  const real = counted("refund"), { agent } = agentOf([CALL[0]!, CALL[0]!, CALL[1]!], [real.tool]);
  const { result } = await run(agent, { realTools: new Set(["refund"]) });
  expect(real.execute).toHaveBeenCalledTimes(2);
  expect(result.tools).toMatchObject([{ real: true, output: { real: "refund" } }, { real: true }]);
});

it("asks for every missing result of one model answer, and does not call the model again", async () => {
  const { agent, model } = agentOf(BOTH, [counted("look_up", undefined, { outputSchema: z.object({ real: z.string() }) }).tool, counted("refund").tool]);
  const { result, replay } = await run(agent);
  expect(result).toMatchObject({ status: "waiting", waitingFor: [{ kind: "tool", ...lookUp }, { kind: "tool", ...refund }], tools: [], checks: [], scores: [], error: null });
  expect(model.calls).toHaveLength(1);
  expect(replay!.models).toHaveLength(1);
});

it("asks once for two equal calls", async () => {
  const { agent } = agentOf([{ toolCalls: [...CALL[0]!.toolCalls!, ...CALL[0]!.toolCalls!] }], [counted("refund").tool]);
  expect((await run(agent)).result.waitingFor).toEqual([{ kind: "tool", ...refund }]);
});

it("waits also when the agent's limit ends the run before the next model call", async () => {
  const { agent } = agentOf(CALL, [counted("refund").tool], { limits: { maxTurns: 1 } });
  expect((await run(agent)).result).toMatchObject({ status: "waiting", waitingFor: [{ kind: "tool", ...refund }] });
});

it("continues with the answers it has: the model is called only for what is new, and a real tool does not run again", async () => {
  const real = counted("look_up"), { agent, model } = agentOf(BOTH, [real.tool, counted("refund").tool]), realTools = new Set(["look_up"]);
  const first = await run(agent, { realTools });
  expect(first.result).toMatchObject({ status: "waiting", waitingFor: [{ kind: "tool", ...refund }], tools: [{ toolName: "look_up", real: true }] });
  // As a store gives it back.
  const replay = JSON.parse(JSON.stringify(first.replay)) as EvalReplay;
  const second = await run(agent, { realTools, replay, evalCase: { toolResults: [{ ...refund, output: { ok: true } }] } });
  expect(second.result).toMatchObject({ status: "passed", text: "Refunded 1", tools: [{ toolName: "look_up", output: { real: "look_up" }, real: true }, { toolName: "refund", output: { ok: true } }] });
  expect(model.calls).toHaveLength(2);
  expect(real.execute).toHaveBeenCalledTimes(1);
});

it("gives a real tool's failure and message back when it continues", async () => {
  const { ToolMessage } = await import("@beavory/core");
  for (const [act, seen] of [[() => { throw new Error("Not found"); }, "Not found"], [() => new ToolMessage("Two orders"), "Two orders"]] as const) {
    const real = counted("look_up", act), { agent, model } = agentOf(BOTH, [real.tool, counted("refund").tool]), realTools = new Set(["look_up"]);
    const { replay } = await run(agent, { realTools });
    await run(agent, { realTools, replay: JSON.parse(JSON.stringify(replay)), evalCase: { toolResults: [{ ...refund, output: 1 }] } });
    expect(JSON.stringify(model.calls[1]!.messages)).toContain(seen);
    expect(real.execute).toHaveBeenCalledTimes(1);
  }
});

it("calls the model again from the first request that differs", async () => {
  let time = 0;
  const { agent, model } = agentOf([CALL[0]!, ...CALL], [counted("refund").tool]);
  const controller = await withPlugins(agent, plugin((setup) => {
    setup.hook(contextHooks.prepare, ({ payload }) => ({ ...payload, instructions: { sections: [{ id: "time", content: String(time++), order: 0 }] } }));
  }));
  const { replay } = await run(agent);
  const { result } = await run(agent, { replay, evalCase: { toolResults: [{ ...refund, output: 1 }] } });
  expect(result.status).toBe("passed");
  expect(model.calls).toHaveLength(3);
  await controller.dispose();
});

it("ends a script at its first missing result, also when the script catches the error", async () => {
  const inner = counted("refund"), code = "try { await shop.refund({ order: 1 }); } catch {} return await shop.refund({ order: 2 });";
  const model = new MockModel([{ toolCalls: [{ name: "codemode", input: { code } }] }, { text: "Done" }]);
  const agent = new Agent({ id: `coder-${++ids}`, model, tools: { codemode: createRunCode({ tools: { shop: [inner.tool] } }) } }) as Agent<any, any, any>;
  expect((await run(agent)).result).toMatchObject({ status: "waiting", waitingFor: [{ kind: "tool", tool: "shop.refund", arguments: { order: 1 } }] });
  expect(model.calls).toHaveLength(1);
  expect(inner.execute).not.toHaveBeenCalled();
});

const approve = defineInterruption({ id: "approve", version: 1, responseSchema: z.boolean(), resolve: (yes) => (yes ? { decision: "allow" as const } : { decision: "deny" as const, reason: "No" }) });
const asking = plugin((setup) => { setup.interruptions.register(approve); setup.hook(toolHooks.before, (_event, context) => context.suspend(approve)); });

it("answers an approval of an equal call only, and otherwise waits for it", async () => {
  const { agent } = agentOf([...CALL, ...CALL, ...CALL], [counted("refund").tool]), controller = await withPlugins(agent, asking);
  const toolResults = [{ ...refund, output: 1 }], approval = { interruption: "approve", ...refund, value: true };
  expect((await run(agent, { evalCase: { toolResults, approvals: [approval] } })).result).toMatchObject({ status: "passed", text: "Refunded 1" });
  const other = await run(agent, { evalCase: { toolResults, approvals: [{ ...approval, arguments: { order: 2 } }] } });
  expect(other.result).toMatchObject({ status: "waiting", waitingFor: [{ kind: "approval", interruption: "approve", ...refund, responseJsonSchema: { type: "boolean" } }] });
  const denied = await run(agent, { replay: other.replay, evalCase: { toolResults, approvals: [{ ...approval, value: false }], expected: { notCalls: ["refund"] } } });
  expect(denied.result).toMatchObject({ status: "failed", tools: [{ status: "denied", real: false }] });
  await controller.dispose();
});

it("names the inner tool of an approval in Code Mode", async () => {
  const inner = counted("refund"), code = "return await shop.refund({ order: 1 });";
  const { agent } = agentOf([{ toolCalls: [{ name: "codemode", input: { code } }] }, { text: "Done" }, { text: "Done" }], []);
  const controller = await withPlugins(agent, new CodeModePlugin({ tools: { shop: [inner.tool] }, requireApproval: ["shop.refund"] }));
  const waiting = await run(agent), [asked] = waiting.result.waitingFor;
  expect(asked).toMatchObject({ kind: "approval", tool: "shop.refund", arguments: { order: 1 } });
  const approval = { interruption: (asked as { interruption: string }).interruption, tool: "shop.refund", arguments: { order: 1 } };
  const options = (value: JsonValue) => ({ replay: waiting.replay, evalCase: { toolResults: [{ tool: "shop.refund", arguments: { order: 1 }, output: "ok" }], approvals: [{ ...approval, value }] } });
  expect((await run(agent, options({ approved: true }))).result).toMatchObject({ status: "passed", tools: [{ toolName: "codemode" }, { toolName: "shop.refund", output: "ok" }] });
  // An answer of the wrong shape is asked for again instead of being given for ever.
  expect((await run(agent, options("yes"))).result).toMatchObject({ status: "waiting", waitingFor: [{ kind: "approval", tool: "shop.refund" }] });
  expect(inner.execute).not.toHaveBeenCalled();
  await controller.dispose();
});

it("answers a real tool that asks, and does not run its first part again when it continues", async () => {
  const execute = vi.fn((_input: unknown, context: { suspend(payload: JsonValue): unknown }) => context.suspend({ amount: 5 })), resume = vi.fn(() => "paid");
  const pay = createTool({ name: "refund", description: "Pay", inputSchema: z.object({ order: z.number() }), payloadSchema: z.object({ amount: z.number() }), responseSchema: z.boolean(), execute: execute as never, resume }) as unknown as Tool;
  const { agent } = agentOf(CALL, [pay]), realTools = new Set(["refund"]);
  const waiting = await run(agent, { realTools });
  expect(waiting.result.waitingFor).toMatchObject([{ kind: "approval", ...refund, payload: { amount: 5 } }]);
  const { interruption } = waiting.result.waitingFor[0] as { interruption: string };
  const done = await run(agent, { realTools, replay: JSON.parse(JSON.stringify(waiting.replay)), evalCase: { approvals: [{ interruption, ...refund, value: true }] } });
  expect(done.result).toMatchObject({ status: "passed", tools: [{ output: "paid", real: true }] });
  expect([execute.mock.calls.length, resume.mock.calls.length]).toEqual([1, 1]);
});

it("gives a saved error to the model as the tool's failure", async () => {
  const { agent, model } = agentOf(CALL, [counted("refund").tool]);
  const { result } = await run(agent, { evalCase: { toolResults: [{ ...refund, error: "Card expired" }], expected: { calls: [refund] } } });
  expect(result).toMatchObject({ status: "passed", tools: [{ status: "failed", error: "Card expired", output: null }] });
  expect(JSON.stringify(model.calls[1]!.messages)).toContain("Card expired");
});

it("scores the answer: a score below min fails it, one without min does not", async () => {
  const seen = vi.fn();
  const scorers = [
    defineScorer({ id: "low", min: 0.5, score: (input) => { seen(input); return 0.4; } }), defineScorer({ id: "info", score: () => 0 }), defineScorer({ id: "none", score: () => null }),
  ];
  const { result } = await run(agentOf(CALL, [counted("refund").tool]).agent, { scorers, evalCase: { toolResults: [{ ...refund, output: 1 }], metadata: { a: 1 } } });
  expect(result).toMatchObject({ status: "failed", scores: [{ scorer: "low", passed: false }, { scorer: "info", passed: null }] });
  expect(seen).toHaveBeenCalledWith(expect.objectContaining({ input: "Refund order 1", text: "Refunded 1", metadata: { a: 1 }, tools: [expect.objectContaining({ toolName: "refund", arguments: { order: 1 } })], durationMs: expect.any(Number) }));
});

it("keeps the answer and the other scores when a scorer breaks", async () => {
  const scorers = [defineScorer({ id: "broken", score: () => { throw new Error("boom"); } }), defineScorer({ id: "ok", score: () => true })];
  expect((await run(agentOf([{ text: "Hi" }], []).agent, { scorers })).result).toMatchObject({ status: "error", text: "Hi", scores: [{ scorer: "ok" }], error: { message: expect.stringContaining("boom") } });
});

it("reports an agent that breaks, and a context its schema refuses, as an error", async () => {
  expect((await run(agentOf([{ error: new Error("Rate limited") }], []).agent)).result).toMatchObject({ status: "error", error: { message: expect.stringContaining("Rate limited") }, checks: [] });
  const { agent, model } = agentOf([{ text: "Hi" }], [], { contextSchema: z.object({ user: z.string() }) });
  expect((await run(agent, { evalCase: { context: { user: 1 } } })).result).toMatchObject({ status: "error", error: { code: "InvalidData" } });
  expect(model.calls).toHaveLength(0);
  expect((await run(agent, { evalCase: { context: { user: "u" } } })).result.status).toBe("passed");
});

it("passes a case with nothing to check only when the agent completed", async () => {
  const { agent } = agentOf([CALL[0]!, CALL[0]!], [counted("refund").tool], { limits: { maxTurns: 1 } }), toolResults = [{ ...refund, output: 1 }];
  expect((await run(agent, { evalCase: { toolResults } })).result.status).toBe("failed");
  expect((await run(agent, { evalCase: { toolResults, expected: { calls: [refund] } } })).result.status).toBe("passed");
});

it("runs in the given scope with the given model, and stores nothing of the Controller", async () => {
  const seen: unknown[] = [], { agent, model } = agentOf([], [counted("refund").tool]), other = new MockModel(CALL);
  const controller = await withPlugins(agent, plugin((setup) => { setup.hook(toolHooks.end, (_event, context) => { seen.push(context.scope); }); }),);
  const { result } = await run(agent, { scope: { shop: "a" }, model: other as ModelAdapter, evalCase: { toolResults: [{ ...refund, output: 1 }] } });
  expect(result.status).toBe("passed");
  expect(seen).toEqual([{ shop: "a" }]);
  expect(model.calls).toHaveLength(0);
  expect((await controller.backend.executions.listStreams({ agentId: agent.id })).items).toEqual([]);
  await controller.dispose();
});

it("rejects with the signal's reason when it is stopped", async () => {
  const stop = new AbortController(), { agent } = agentOf([{ gate: new Promise(() => { }) }], []);
  const running = run(agent, { signal: stop.signal });
  setTimeout(() => stop.abort(new Error("stopped")), 10);
  await expect(running).rejects.toThrow("stopped");
});
