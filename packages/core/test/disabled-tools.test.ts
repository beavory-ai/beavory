import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as z from "zod";
import { Agent, Controller, createTool, MemoryStorage, type AgentStorage, type Session } from "../src/index.js";
import { MockModel, type MockModelScript } from "../src/testing/mock-model.js";

const call = (name: string): MockModelScript => ({ toolCalls: [{ name, input: {} }] });
const run = vi.fn(() => "refunded");
const inputSchema = z.object({});
const tools = {
  find: createTool({ name: "find", description: "Find", inputSchema, execute: () => "found" }),
  refund: createTool({ name: "refund", description: "Refund", inputSchema, execute: run }),
  ask: createTool({ name: "ask", description: "Ask", inputSchema, responseSchema: z.string(), execute: (_input, context) => context.suspend() }),
};
const controllers: Controller<any>[] = [];
async function setup(scripts: MockModelScript[], { storage = new MemoryStorage(), id = randomUUID() }: { storage?: AgentStorage; id?: string } = {}) {
  const model = new MockModel(scripts), agent = new Agent({ id, model, tools });
  const controller = new Controller({ id, agent, storage });
  controllers.push(controller);
  await controller.initialize();
  const offered = () => model.calls.map((request) => request.tools.map(({ name }) => name));
  return { agent, controller, offered };
}
const idle = (session: Session<any>) => vi.waitFor(() => expect(session.isIdle()).toBe(true));
const answer = (interrupt: unknown) => ({ resume: { interrupt: interrupt as { id: string; threadId: string; kind: "tool-result"; definitionId: "ask" }, value: "yes" } });
const ALL = ["find", "refund", "ask"];

afterEach(async () => {
  run.mockClear();
  await Promise.all(controllers.splice(0).map((controller) => controller.dispose()));
});

describe("disabledTools", () => {
  it("hides the tool from the model for that run only", async () => {
    const { agent, offered } = await setup([{ text: "one" }, { text: "two" }]);
    await agent.generate("hi", { disabledTools: ["refund"] });
    await agent.generate("hi");
    expect(offered()).toEqual([["find", "ask"], ALL]);
  });

  it("refuses a call the model makes anyway, and goes on", async () => {
    const { agent } = await setup([call("refund"), { text: "sorry" }]);
    const result = await agent.generate("hi", { disabledTools: ["refund"] });
    expect(run).not.toHaveBeenCalled();
    expect(result).toMatchObject({ status: "completed", text: "sorry", tools: [{ toolName: "refund", status: "denied", error: null }] });
  });

  it("takes only an array of names the agent has", async () => {
    const { agent, controller } = await setup([call("ask")]);
    for (const wrong of ["refund", [1], null])
      await expect(async () => agent.generate("hi", { disabledTools: wrong as never })).rejects.toMatchObject({ code: "InvalidConfiguration" });
    await expect(agent.generate("hi", { disabledTools: ["refnd"] })).rejects.toMatchObject({ code: "UnknownTool", message: expect.stringContaining("refnd") });
    const session = await controller.createSession();
    await session.thread.create();
    await expect(session.followUp("hi", { disabledTools: ["refnd"] })).rejects.toMatchObject({ code: "UnknownTool" });
    expect(session.followUp.count()).toBe(0);
    await session.followUp("hi");
    await vi.waitFor(() => expect(session.state.get().status).toBe("suspended"));
    const interrupt = session.state.get().interrupt!;
    await expect(session.resume({ interrupt, value: "yes", disabledTools: ["refnd"] } as never)).rejects.toMatchObject({ code: "UnknownTool" });
    expect(session.state.get().status).toBe("suspended");
  });

  it("is per input of a Session and does not touch another Session", async () => {
    const { controller, offered } = await setup([{ text: "1" }, { text: "2" }, { text: "3" }]);
    const first = await controller.createSession(), second = await controller.createSession();
    await first.thread.create();
    await second.thread.create();
    await first.followUp("a", { disabledTools: ["refund", "ask"] });
    await idle(first);
    await second.followUp("b");
    await idle(second);
    await first.followUp("c");
    await idle(first);
    expect(offered()).toEqual([["find"], ALL, ALL]);
  });

  it("is kept over a suspension and a restart, until a resume gives another list", async () => {
    const storage = new MemoryStorage(), id = randomUUID();
    const before = await setup([call("ask")], { storage, id });
    const waiting = await before.agent.generate("hi", { disabledTools: ["refund"] });
    if (waiting.status !== "suspended") throw new Error(waiting.status);
    await controllers.pop()!.dispose();

    const after = await setup([{ text: "other" }, call("refund"), call("ask"), call("refund"), { text: "done" }], { storage, id });
    // MockModel numbers its tool calls from its first request: this one keeps them apart from those already stored.
    await after.agent.generate("another thread");
    const again = await after.agent.generate(answer(waiting.interrupt));
    if (again.status !== "suspended") throw new Error(again.status);
    expect(run).not.toHaveBeenCalled();
    expect(after.offered()).toEqual([ALL, ["find", "ask"], ["find", "ask"]]);
    const done = await after.agent.generate(answer(again.interrupt), { disabledTools: [] });
    expect(done.status).toBe("completed");
    expect(run).toHaveBeenCalledTimes(1);
    expect(after.offered().at(-1)).toEqual(ALL);
  });

  it("does not take back a call that was already allowed", async () => {
    const { agent, offered } = await setup([call("ask"), { text: "done" }]);
    const waiting = await agent.generate("hi");
    if (waiting.status !== "suspended") throw new Error(waiting.status);
    const done = await agent.generate(answer(waiting.interrupt), { disabledTools: ["ask"] });
    expect(done).toMatchObject({ status: "completed", tools: [{ toolName: "ask", status: "succeeded" }] });
    expect(offered().at(-1)).toEqual(["find", "refund"]);
  });
});
