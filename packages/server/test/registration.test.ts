import { afterEach, expect, test } from "vitest";
import { Agent, Controller } from "@beavory/core";
import { MockModel } from "@beavory/core/testing";
import * as server from "../src/index.js";

const agents: Agent[] = [];
afterEach(async () => { for (const agent of agents) await agent.shutdown(); });
function agent() {
  const value = new Agent({ id: crypto.randomUUID(), model: new MockModel([]) });
  agents.push(value);
  return value;
}

test("rejects empty runtimes and invalid configuration before bootstrap", () => {
  expect(() => new server.Beavory({})).toThrow();
  // The listening address belongs to listen(), not to the runtime.
  for (const field of ["port", "hostname"]) expect(() => new server.Beavory({ agents: [agent()], server: { [field]: 0 } } as never)).toThrow();
  expect(() => new server.Beavory({ agents: [agent()], surprise: true } as never)).toThrow();
});

test("hosts register their own application routes and middleware", () => {
  expect(server).not.toHaveProperty("registerRoute");
  expect(server).not.toHaveProperty("registerMiddleware");
  for (const name of ["routes", "middlewares"])
    expect(() => new server.Beavory({ agents: [agent()], server: { [name]: [] } })).toThrow("Unexpected configuration fields");
});

test("prevents duplicate runtime registration", () => {
  const value = agent();
  expect(() => new server.Beavory({ agents: [value, value] })).toThrow();
});

test("lists every registered Agent once and looks each up by id, Controllers' included", async () => {
  const independent = agent(), owned = new Agent({ id: crypto.randomUUID(), model: new MockModel([]) });
  const controller = new Controller({ id: crypto.randomUUID(), agent: owned });
  const beavory = new server.Beavory({ agents: [independent], controllers: [controller] });
  try {
    expect(beavory.listAgents()).toEqual([owned, independent]);
    expect(beavory.getAgent(owned.id)).toBe(owned);
    expect(beavory.getAgent(independent.id)).toBe(independent);
    // @ts-expect-error no Agent is registered as "missing"; at runtime it throws AgentNotFound
    expect(() => beavory.getAgent("missing")).toThrow(expect.objectContaining({ code: "AgentNotFound" }));
  } finally {
    await beavory.shutdown();
  }
});
