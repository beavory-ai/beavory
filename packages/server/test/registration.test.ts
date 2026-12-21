import { afterEach, expect, test } from "vitest";
import { Agent, Controller } from "@tessar/core";
import { ScriptedProvider } from "@tessar/core/testing";
import * as server from "../src/index.js";

const agents: Agent[] = [];
afterEach(async () => { for (const agent of agents) await agent.shutdown(); });
function agent() {
  const value = new Agent({ id: crypto.randomUUID(), model: new ScriptedProvider([]) });
  agents.push(value);
  return value;
}

test("rejects empty runtimes and invalid configuration before bootstrap", () => {
  expect(() => new server.Tessar({})).toThrow();
  // The listening address belongs to listen(), not to the runtime.
  for (const field of ["port", "hostname"]) expect(() => new server.Tessar({ agents: [agent()], server: { [field]: 0 } } as never)).toThrow();
  expect(() => new server.Tessar({ agents: [agent()], surprise: true } as never)).toThrow();
});

test("hosts register their own application routes and middleware", () => {
  expect(server).not.toHaveProperty("registerRoute");
  expect(server).not.toHaveProperty("registerMiddleware");
  for (const name of ["routes", "middlewares"])
    expect(() => new server.Tessar({ agents: [agent()], server: { [name]: [] } })).toThrow("Unexpected configuration fields");
});

test("prevents duplicate runtime registration", () => {
  const value = agent();
  expect(() => new server.Tessar({ agents: [value, value] })).toThrow();
});

test("lists every registered Agent once and looks each up by id, Controllers' included", async () => {
  const independent = agent(), owned = new Agent({ id: crypto.randomUUID(), model: new ScriptedProvider([]) });
  const controller = new Controller({ id: crypto.randomUUID(), agent: owned });
  const tessar = new server.Tessar({ agents: [independent], controllers: [controller] });
  try {
    expect(tessar.listAgents()).toEqual([owned, independent]);
    expect(tessar.getAgent(owned.id)).toBe(owned);
    expect(tessar.getAgent(independent.id)).toBe(independent);
    // @ts-expect-error no Agent is registered as "missing"; at runtime it throws AgentNotFound
    expect(() => tessar.getAgent("missing")).toThrow(expect.objectContaining({ code: "AgentNotFound" }));
  } finally {
    await tessar.shutdown();
  }
});
