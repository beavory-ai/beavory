import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { z } from "zod";
import * as core from "../src/index.js";
import * as tools from "../src/tools/index.js";
import { MockModel } from "../src/testing/mock-model.js";

// @ts-expect-error Runtime orchestration is not part of the application SDK.
import type { ExecutionFrame, PluginHost } from "../src/index.js";
// @ts-expect-error Child orchestration protocols are not part of the core SDK.
import type { ChildReservation } from "../src/index.js";

it("names Agent accessors get* and list*", async () => {
  const agent = new core.Agent({ id: randomUUID(), model: { providerId: "test", modelId: "test" } });
  try {
    expect(agent.listTools()).toEqual([]);
    expect(agent.getInstructions()).toBeDefined();
    expect(agent.getLimits()).toMatchObject({ maxTurns: 32 });
    for (const old of ["listTool", "limits", "getInstruction"]) expect(old in agent).toBe(false);
  } finally {
    await agent.shutdown();
  }
});
it("provides Agent Controller and Session directly from the core package", () => {
  expect(typeof (core as any).Agent).toBe("function");
  expect(typeof (core as any).Controller).toBe("function");
  expect(typeof (core as any).Session).toBe("function");
  expect("AgentEngine" in core).toBe(false);
});

it("reads Agent defaults without initialization or changing them during execution", async () => {
  const model = new MockModel([{ text: "answer" }]);
  const tool = core.defineTool({
    name: "lookup",
    description: "Look up a record",
    inputSchema: z.object({}),
    execute: () => "found",
  });
  const instructions = core.buildInstruction([
    { id: "base", content: "Be concise." },
  ]);
  const agent = new core.Agent({
    id: randomUUID(),
    model,
    tools: { lookup: tool },
    instructions,
  });
  try {
    expect(agent.listTools()).toEqual([tool]);
    expect(agent.getModel()).toBe(model);
    expect(agent.getInstructions()).toEqual(instructions);
    expect(agent.getLimits()).toEqual({
      maxTurns: 32,
      maxModelAttempts: 64,
      maxToolCalls: 128,
      outputRetries: 1,
    });
    expect(Object.isFrozen(agent.getLimits())).toBe(true);
    expect(model.calls).toHaveLength(0);
    const concrete: MockModel = agent.getModel();
    expect(concrete).toBe(model);
    if (false) {
      // @ts-expect-error Agent configuration is read through methods.
      agent.model;
      // @ts-expect-error Agent configuration is read through methods.
      agent.tools;
      // @ts-expect-error Agent configuration is read through methods.
      agent.instructions;
    }
    await agent.generate("hello", { model: "alternate" });
    expect(agent.getModel()).toBe(model);
    expect(agent.getModel().ref.modelId).toBe("test");
    expect(agent.getInstructions()).toEqual(instructions);
  } finally {
    await agent.shutdown();
  }
});

it("keeps runtime construction helpers out of the package entrypoint", () => {
  expect(tools.defineTool).toBe(core.defineTool);
  expect(tools).not.toHaveProperty("normalizeToolOutput");
  for (const name of [
    "PluginHost",
    "RegistryLease",
    "CommitCoordinator",
    "StateQueries",
    "ThreadService",
    "ForkService",
    "PluginStateAccess",
    "EffectService",
    "childStateDefinition",
    "Suspension",
    "ModelRegistry",
    "inputMessages",
    "createModelAttempt",
    "normalizeToolOutput",
    "hookKinds",
    "StateView",
    "stateTool",
    "ProfileResolver",
  ])
    expect(core).not.toHaveProperty(name);
  for (const name of [
    "Agent",
    "Controller",
    "Session",
    "Thread",
    "defineTool",
    "buildInstruction",
    "defineEffect",
    "defineInterruption",
    "parseData",
    "parsePayload",
    "requireSchema",
  ]) {
    expect(core).toHaveProperty(name);
  }
});

it("names the Agent stop reasons", () => {
  expect(core.STOP_REASON).toEqual({
    MAX_TURNS: "MaxTurns",
    MAX_MODEL_ATTEMPTS: "MaxModelAttempts",
    MAX_TOOL_CALLS: "MaxToolCalls",
    POLICY_STOPPED: "PolicyStopped",
  });
});

it("exports defineTool and not createTool", () => {
  expect(core.defineTool).toBeTypeOf("function");
  expect("createTool" in core).toBe(false);
});
