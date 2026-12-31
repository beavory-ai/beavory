import { expect, it } from "vitest";
import { z } from "zod";
import { Agent, Controller, createTool, defineInterruption, ToolDecision, tool, turn, type Plugin } from "../../src/index.js";
import { MockModel } from "../../src/testing/index.js";

const check = createTool({ name: "check", description: "Check", inputSchema: z.object({}), execute: () => "done" });
const ask = defineInterruption({ id: "ask", version: 1, responseSchema: z.boolean(), resolve: () => ToolDecision.allow() });
const guard: Plugin = {
  id: "guard", version: 3, setup(context) {
    context.tools.register(check);
    context.interruptions.register(ask);
    context.hook(tool.before, () => { }); context.hook(tool.before, () => { }); context.hook(turn.end, () => { });
  },
};

it("lists the attached plugins with what each registered, in the order of their hooks", async () => {
  const audit: Plugin = { id: "audit", setup() { } };
  const controller = new Controller({ id: "listed", agent: new Agent({ id: "listed", model: new MockModel([]) }), plugins: [guard, audit] });
  expect(() => controller.plugins.list()).toThrow(expect.objectContaining({ code: "ControllerNotReady" }));
  await controller.initialize();
  try {
    const [first, second] = controller.plugins.list();
    expect(first!.plugin).toBe(guard);
    expect(first!.capabilities.map(({ kind, id }) => [kind, id])).toEqual([["tool", "check"], ["interruption", "ask"]]);
    expect(first!.capabilities[0]!.value).toBe(check);
    expect(first!.hooks).toEqual([{ event: "tool.before", kind: "decision" }, { event: "turn.end", kind: "notification" }]);
    expect(second).toEqual({ plugin: audit, capabilities: [], hooks: [] });
    await controller.plugins.detach("guard");
    expect(controller.plugins.list().map(({ plugin }) => plugin.id)).toEqual(["audit"]);
    await controller.plugins.attach(guard);
    expect(controller.plugins.list().map(({ plugin }) => plugin.id)).toEqual(["audit", "guard"]);
  } finally { await controller.dispose(); }
});
