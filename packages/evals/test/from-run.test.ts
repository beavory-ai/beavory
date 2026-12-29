import { Agent, AssistantMessage, Controller, createTool, defineInterruption, HumanMessage, tool as toolHooks, ToolMessage, type Plugin, type Tool } from "@beavory/core";
import { MockModel, type MockModelScript } from "@beavory/core/testing";
import { CodeModePlugin } from "@beavory/code-mode";
import { expect, it, vi } from "vitest";
import { z } from "zod";
import { Evals, MemoryEvalStore } from "../src/index.js";

let ids = 0;
const code = (value: string) => expect.objectContaining({ code: value });
const call = (...orders: number[]): MockModelScript => ({ toolCalls: orders.map((order) => ({ name: "refund", input: { order } })) });
const DONE: MockModelScript = { text: "Done" };
const approve = defineInterruption({ id: "approve", version: 1, responseSchema: z.boolean(), resolve: (yes) => (yes ? { decision: "allow" as const } : { decision: "deny" as const, reason: "No" }) });
/** Asks for orders above 100. */
const asking: Plugin = {
  id: "guard", setup: (setup) => {
    setup.interruptions.register(approve);
    setup.hook(toolHooks.before, ({ payload }, context) => (Number(payload.arguments.order) > 100 ? context.suspend(approve) : { decision: "allow" }));
  },
};
/** An Agent with storage whose tool "refund" really runs, and a dataset "d" for it. */
async function setup(scripts: MockModelScript[], { act = ({ order }) => ({ refunded: order }), plugins = () => [asking], more = {} }: { act?: (input: { order: number }) => unknown; plugins?: (tool: Tool) => Plugin[]; more?: object } = {}) {
  const execute = vi.fn(act), model = new MockModel(scripts);
  const tool = createTool({ name: "refund", description: "Refund", inputSchema: z.object({ order: z.number() }), execute: execute as never }) as unknown as Tool;
  const agent = new Agent({ id: `stored-${++ids}`, model, tools: { refund: tool }, ...more }) as Agent<any, any, any>;
  const controller = new Controller({ id: `desk-${ids}`, agent, plugins: plugins(tool) });
  await controller.initialize();
  const evals = new Evals({ store: new MemoryEvalStore(), agents: [agent] });
  await evals.datasets.create({ id: "d", agentId: agent.id });
  const again = async () => {
    execute.mockClear();
    const experiment = await evals.experiments.run({ datasetId: "d" });
    expect(execute).not.toHaveBeenCalled();
    return (await evals.experiments.results(experiment.id)).items[0]!;
  };
  return { agent, controller, evals, model, again };
}

it("copies the conversation, the context and what the tools gave, and then waits for nothing", async () => {
  const { agent, controller, evals, model, again } = await setup([call(1, 2, 3), DONE, call(1, 2, 3), DONE], {
    act: ({ order }) => { if (order === 2) throw new Error("Card expired"); return order === 3 ? new ToolMessage("By hand") : { refunded: order }; },
    more: { contextSchema: z.object({ user: z.string() }) },
  });
  const { streamId } = await agent.generate([new HumanMessage("Hi"), new AssistantMessage("Hello"), new HumanMessage("Refund them")], { context: { user: "u" }, scope: { user: "u" } });
  const evalCase = await evals.cases.createFromRun({ datasetId: "d", streamId });
  expect(evalCase).toMatchObject({
    datasetId: "d", scope: {}, input: [{ role: "user" }, { role: "assistant" }, { role: "user", content: [{ text: "Refund them" }] }], context: { user: "u" }, approvals: [], expected: {}, metadata: null,
    toolResults: [
      { tool: "refund", arguments: { order: 1 }, output: { refunded: 1 } }, { tool: "refund", arguments: { order: 2 }, error: "Card expired" },
      { tool: "refund", arguments: { order: 3 }, output: "By hand" },
    ],
  });
  expect(await evals.cases.get(evalCase.id)).toEqual(evalCase);
  expect(await again()).toMatchObject({ status: "passed", waitingFor: [] });
  expect(model.calls[3]!.messages.map(({ role }) => role)).toEqual(model.calls[1]!.messages.map(({ role }) => role));
  await controller.dispose();
});

it("copies the answers a person gave, and no result of a denied call", async () => {
  const { agent, controller, evals, again } = await setup([call(101, 102), DONE, call(101, 102), DONE]);
  let outcome = await agent.generate("Refund them");
  await expect(evals.cases.createFromRun({ datasetId: "d", streamId: outcome.streamId })).rejects.toEqual(code("EvalConflict"));
  for (const value of [true, false]) outcome = await agent.generate({ resume: { interrupt: outcome.interrupt!, value } });
  expect(await evals.cases.createFromRun({ datasetId: "d", streamId: outcome.streamId })).toMatchObject({
    toolResults: [{ tool: "refund", arguments: { order: 101 }, output: { refunded: 101 } }],
    approvals: [{ interruption: "approve", tool: "refund", arguments: { order: 101 }, value: true }, { interruption: "approve", tool: "refund", arguments: { order: 102 }, value: false }],
  });
  expect(await again()).toMatchObject({ status: "passed", tools: [{ status: "succeeded" }, { status: "denied" }] });
  await controller.dispose();
});

const script = (source: string): MockModelScript => ({ toolCalls: [{ name: "codemode", input: { code: source } }] });
const coder = (requireApproval: string[]) => ({ plugins: (tool: Tool) => [new CodeModePlugin({ tools: { shop: [tool] }, requireApproval })], more: { tools: {} } });

it("copies the calls and answers inside a script where they are stored", async () => {
  const source = "try { await shop.refund({ order: 2 }); } catch {} return await shop.refund({ order: 1 });";
  const { agent, controller, evals, again } = await setup([script(source), DONE, script(source), DONE], {
    act: ({ order }) => { if (order === 2) throw new Error("Card expired"); return { refunded: order }; }, ...coder(["shop.refund"]),
  });
  let outcome = await agent.generate("Refund it");
  // An answer of the wrong shape is asked for again, and is not one of the case's.
  for (const value of [{ approved: true }, "yes", { approved: true }]) outcome = await agent.generate({ resume: { interrupt: outcome.interrupt!, value } });
  expect(outcome.status).toBe("completed");
  const evalCase = await evals.cases.createFromRun({ datasetId: "d", streamId: outcome.streamId });
  expect(evalCase.toolResults).toEqual([{ tool: "shop.refund", arguments: { order: 2 }, error: "Card expired" }, { tool: "shop.refund", arguments: { order: 1 }, output: { refunded: 1 } }]);
  expect(evalCase.approvals).toEqual([2, 1].map((order) => ({ interruption: "codemode", tool: "shop.refund", arguments: { order }, value: { approved: true } })));
  expect(await again()).toMatchObject({ status: "passed", waitingFor: [], tools: [{ toolName: "codemode", output: { result: { refunded: 1 } } }, {}, {}] });
  await controller.dispose();
});

it("asks for the calls of a script that were not stored, instead of giving the old result of the script", async () => {
  const source = "return await shop.refund({ order: 1 });", { agent, controller, evals, again } = await setup([script(source), DONE, script(source), DONE], coder([]));
  const { streamId } = await agent.generate("Refund it");
  expect((await evals.cases.createFromRun({ datasetId: "d", streamId })).toolResults).toEqual([]);
  expect(await again()).toMatchObject({ status: "waiting", waitingFor: [{ kind: "tool", tool: "shop.refund", arguments: { order: 1 } }] });
  await controller.dispose();
});

it("refuses a run that it cannot copy", async () => {
  const { agent, controller, evals } = await setup([DONE, { error: new Error("Rate limited") }]), scope = { shop: "a" };
  const { streamId } = await agent.generate("Hi", { scope });
  await evals.datasets.create({ id: "a", agentId: agent.id, scope });
  expect(await evals.cases.createFromRun({ datasetId: "a", streamId }, { scope })).toMatchObject({ datasetId: "a", scope });
  await expect(evals.cases.createFromRun({ datasetId: "a", streamId: "missing" })).rejects.toEqual(code("StreamNotFound"));
  await expect(evals.cases.createFromRun({ datasetId: "missing", streamId })).rejects.toEqual(code("EvalDatasetNotFound"));
  await expect(evals.cases.createFromRun({ datasetId: "a", streamId }, { scope: { shop: "b" } })).rejects.toEqual(code("EvalDatasetNotFound"));
  await evals.datasets.create({ id: "b", agentId: agent.id, scope: { shop: "b" } });
  await expect(evals.cases.createFromRun({ datasetId: "b", streamId }, { scope: { shop: "b" } })).rejects.toEqual(code("StreamNotFound"));
  await controller.dispose();
});

it("copies a run that failed, and refuses one of an agent without storage", async () => {
  const { agent, controller, evals } = await setup([DONE, { error: new Error("Rate limited") }]);
  await agent.generate("Hi");
  let failed: { streamId: string; status: string } | undefined;
  for await (const event of agent.stream("Refund it")) if (event.type === "stream.end") failed = event.payload;
  expect(failed!.status).toBe("failed");
  const { streamId } = failed!;
  expect(await evals.cases.createFromRun({ datasetId: "d", streamId })).toMatchObject({ input: [{ content: [{ text: "Refund it" }] }], toolResults: [] });
  const alone = new Agent({ id: `alone-${++ids}`, model: new MockModel([DONE]) }) as Agent<any, any, any>, other = new Evals({ store: new MemoryEvalStore(), agents: [alone] });
  await other.datasets.create({ id: "d", agentId: alone.id });
  await expect(other.cases.createFromRun({ datasetId: "d", streamId: (await alone.generate("Hi")).streamId })).rejects.toThrow("stores no runs");
  await controller.dispose();
});
