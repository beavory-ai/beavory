import { expect, it, vi } from "vitest";
import { z } from "zod";
import { Agent, Controller, createTool, defineInterruption, tool as toolHooks, type JsonObject, type ModelRequest, type Plugin, type Tool } from "../src/index.js";
import { createMemoryBackend } from "../src/state/memory-backend.js";
import type { AgentTrial, TrialAgent } from "../src/engine/trial.js";
import { MockModel, type MockModelScript } from "../src/testing/index.js";

const TRIAL = Symbol.for("beavory.agentTrial");
const CALL: MockModelScript[] = [{ toolCalls: [{ name: "refund", input: { order: 1 } }] }, { text: "done" }];
let ids = 0;
const unique = (name: string) => `${name}-${++ids}`;
/** A call signal with a trial that answers tools with `answer` and leaves the model alone, unless told otherwise. */
function trial(answer: AgentTrial["tool"], model: AgentTrial["model"] = (_request, run) => run()) {
  const calls: { tool: string; arguments: JsonObject; parent: string | null }[] = [], { signal } = new AbortController();
  Object.assign(signal, { [TRIAL]: { tool: (call, run) => { calls.push(call); return answer(call, run); }, model } satisfies AgentTrial });
  return { calls, signal };
}
function refunding(options: { outputSchema?: z.ZodType; execute?: () => unknown } = {}) {
  const execute = vi.fn(options.execute ?? (() => ({ real: true })));
  const refund: Tool = createTool({ name: "refund", description: "Refund", inputSchema: z.object({ order: z.number() }), ...(options.outputSchema ? { outputSchema: options.outputSchema } : {}), execute: execute as () => { real: boolean } }) as unknown as Tool;
  return { execute, refund };
}
const agentWith = (refund: Tool, script = CALL): Agent => new Agent({ id: unique("support"), model: new MockModel(script), tools: { refund } });
const saved = async () => ({ ok: true });

it("answers a tool call without running it", async () => {
  const { execute, refund } = refunding(), { calls, signal } = trial(saved);
  const result = await agentWith(refund).generate("hi", { signal });
  expect(result).toMatchObject({ status: "completed", text: "done", tools: [{ status: "succeeded", output: { ok: true } }] });
  expect(execute).not.toHaveBeenCalled();
  expect(calls).toEqual([{ tool: "refund", arguments: { order: 1 }, parent: null }]);
});

it("runs the tool when the trial calls run", async () => {
  const { execute, refund } = refunding(), { signal } = trial((_call, run) => run());
  expect((await agentWith(refund).generate("hi", { signal })).tools).toMatchObject([{ status: "succeeded", output: { real: true } }]);
  expect(execute).toHaveBeenCalledTimes(1);
});

it("takes a throw from the trial as the tool's failure", async () => {
  const { refund } = refunding(), { signal } = trial(async () => { throw new Error("Card expired"); });
  const result = await agentWith(refund).generate("hi", { signal });
  expect(result.tools).toMatchObject([{ status: "failed", error: { message: "Card expired" } }]);
  expect(JSON.stringify(result.messages)).toContain("Tool failed: Card expired");
});

it("checks an answer against the tool's outputSchema", async () => {
  const { refund } = refunding({ outputSchema: z.object({ amount: z.number() }), execute: () => ({ amount: 1 }) }), { signal } = trial(saved);
  expect((await agentWith(refund).generate("hi", { signal })).tools).toMatchObject([{ status: "failed", error: { code: "InvalidData" } }]);
});

it("gives primary model calls to the trial", async () => {
  const model = new MockModel([{ text: "real" }]), seen: ModelRequest[] = [];
  const { signal } = trial(saved, async function* (request) {
    seen.push(request);
    yield { type: "response", response: { message: { schemaVersion: 1, id: "stored", role: "assistant", content: [{ type: "text", text: "stored" }] } } };
  });
  const result = await new Agent({ id: unique("support"), model }).generate("hi", { signal });
  expect(result.text).toBe("stored");
  expect(model.calls).toHaveLength(0);
  expect(seen[0]!.messages).toHaveLength(1);
});

const approve = defineInterruption({ id: "approve", version: 1, responseSchema: z.boolean(), resolve: (yes) => (yes ? { decision: "allow" as const } : { decision: "deny" as const, reason: "No" }) });
async function controlled(agent: Agent<any, any, any>, setup: Plugin["setup"]) {
  const backend = createMemoryBackend(), commit = vi.spyOn(backend.commits, "commit"), acquire = vi.spyOn(backend.ownership, "acquire");
  const controller = new Controller({ id: unique("desk"), agent, plugins: [{ id: "guard", setup }], storage: { state: async () => backend } });
  await controller.initialize();
  return { controller, commit, acquire, backend };
}

it("covers plugin tools, runs plugin hooks and leaves the Controller's storage and plugins alone", async () => {
  const { execute, refund } = refunding(), { signal } = trial(saved), hook = vi.fn(), agent = new Agent({ id: unique("support"), model: new MockModel([...CALL, ...CALL]) });
  const { controller, commit, acquire, backend } = await controlled(agent, (plugin) => { plugin.tools.register(refund); plugin.hook(toolHooks.end, hook); });
  commit.mockClear();
  expect((agent as unknown as Record<symbol, TrialAgent>)[TRIAL]!.tools().map(({ name }) => name)).toEqual(["refund"]);
  expect(await agent.generate("hi", { signal })).toMatchObject({ status: "completed", tools: [{ output: { ok: true } }] });
  expect([execute, commit, acquire].map((spy) => spy.mock.calls.length)).toEqual([0, 0, 0]);
  expect(hook).toHaveBeenCalledTimes(1);
  expect((await backend.executions.listStreams({ agentId: agent.id })).items).toEqual([]);
  // The Controller and its plugins still work.
  expect(await agent.generate("hi")).toMatchObject({ status: "completed", tools: [{ output: { real: true } }] });
  expect((await backend.executions.listStreams({ agentId: agent.id })).items).toHaveLength(1);
  await controller.dispose();
});

it("says which model a selection runs as, or that nothing can run it", () => {
  const { model } = (new Agent({ id: unique("support"), model: new MockModel([]) }) as unknown as Record<symbol, TrialAgent>)[TRIAL]!;
  expect([model(), model("other")]).toMatchObject([{ providerId: "mock", modelId: "mock-model" }, { providerId: "mock", modelId: "other" }]);
  expect(() => model({ providerId: "elsewhere", modelId: "x" })).toThrow(expect.objectContaining({ code: "MissingProvider" }));
});

it("asks nothing for a call that tool.before denied", async () => {
  const { refund } = refunding(), { calls, signal } = trial(saved), agent = agentWith(refund);
  const { controller } = await controlled(agent, (plugin) => { plugin.hook(toolHooks.before, () => ({ decision: "deny", reason: "No" })); });
  expect((await agent.generate("hi", { signal })).tools).toMatchObject([{ status: "denied" }]);
  expect(calls).toEqual([]);
  await controller.dispose();
});

it("resumes a trial that waited for an approval, and ends one that is left waiting", async () => {
  const { execute, refund } = refunding(), { calls, signal } = trial(saved), agent = agentWith(refund, [...CALL, ...CALL]);
  const { controller, commit } = await controlled(agent, (plugin) => { plugin.interruptions.register(approve); plugin.hook(toolHooks.before, (_event, context) => context.suspend(approve)); });
  commit.mockClear();
  const first = await agent.generate("hi", { signal });
  expect(first.status).toBe("suspended");
  expect(calls).toEqual([]);
  const done = await agent.generate({ resume: { interrupt: first.interrupt!, value: true } }, { signal });
  expect(done).toMatchObject({ status: "completed", text: "done" });
  expect(calls).toHaveLength(1);
  const waiting = await agent.generate("again", { signal });
  await agent.abort(waiting.streamId);
  expect([execute.mock.calls.length, commit.mock.calls.length]).toEqual([0, 0]);
  await controller.dispose();
});

it("does not reach an Agent that a real tool calls", async () => {
  const inner = refunding(), nested = agentWith(inner.refund);
  const ask = createTool({ name: "refund", description: "Ask", inputSchema: z.object({ order: z.number() }), execute: async (_input, { signal }) => (await nested.generate("hi", { signal })).text });
  const { calls, signal } = trial((_call, run) => run());
  await new Agent({ id: unique("support"), model: new MockModel(CALL), tools: { refund: ask } }).generate("hi", { signal });
  expect(inner.execute).toHaveBeenCalledTimes(1);
  expect(calls).toHaveLength(1);
});

it("lets a tool that asks the trial itself run, with the trial on its context, also under another name", async () => {
  const seen: unknown[] = [];
  const script = createTool({ name: "script", description: "Script", inputSchema: z.object({ order: z.number() }), execute: (_input, context) => { seen.push((context as unknown as Record<symbol, unknown>)[TRIAL]); return "ran"; } });
  Object.assign(script, { [TRIAL]: { paths: ["shop.refund"] } });
  const { calls, signal } = trial(saved);
  const agent = new Agent({ id: unique("support"), model: new MockModel([...CALL, ...CALL]), tools: { refund: script } });
  expect((await agent.generate("hi", { signal })).tools).toMatchObject([{ output: "ran" }]);
  await agent.generate("hi");
  expect(calls).toEqual([]);
  expect(seen).toEqual([(signal as unknown as Record<symbol, unknown>)[TRIAL], undefined]);
});

it("reads a stored run with its conversation, context, tools and interrupts, in its scope only", async () => {
  const { refund } = refunding();
  const agent: Agent<any, any, any> = new Agent({ id: unique("support"), model: new MockModel([...CALL, { text: "later" }]), tools: { refund }, contextSchema: z.object({ user: z.string() }) });
  const { controller } = await controlled(agent, (plugin) => { plugin.interruptions.register(approve); plugin.hook(toolHooks.before, (_event, context) => context.suspend(approve)); });
  const scope = { shop: "a" };
  const history = [{ role: "user" as const, text: "One" }, { role: "assistant" as const, text: "Two" }, { role: "user" as const, text: "Refund" }]
    .map(({ role, text }, index) => ({ schemaVersion: 1 as const, id: `m${index}`, role, content: [{ type: "text" as const, text }] }));
  const first = await agent.generate(history, { scope, context: { user: "u" } });
  await agent.generate({ resume: { interrupt: first.interrupt!, value: true } }, { scope });
  const { readRun } = (agent as unknown as Record<symbol, TrialAgent>)[TRIAL]!;
  const run = await readRun(first.streamId, scope);
  expect(run).toMatchObject({
    agentId: agent.id, status: "completed", context: { user: "u" }, tools: [{ toolName: "refund", output: { real: true } }],
    interrupts: [{ definitionId: "approve", response: true }],
  });
  expect(run!.input.map(({ id }) => id)).toEqual(["m0", "m1", "m2"]);
  expect(await readRun(first.streamId, { shop: "b" })).toBeNull();
  expect(await readRun("missing", scope)).toBeNull();
  await controller.dispose();
});
