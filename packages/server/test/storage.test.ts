import { Agent, Controller, MemoryStorage } from "@beavory/core";
import { MockModel } from "@beavory/core/testing";
import { Evals } from "@beavory/evals";
import { END, Graph, last } from "@beavory/graph";
import { expect, it, vi } from "vitest";
import { z } from "zod";
import { MemoryEvalStore } from "../../evals/src/memory-store.js";
import { MemoryGraphStore } from "../../graph/src/memory-store.js";
import { runtimeFor } from "../src/runtime/context.js";
import { Beavory, type ServerStorage } from "../src/index.js";

let ids = 0;
const agentOf = () => new Agent({ id: `stored-${++ids}`, model: new MockModel([{ text: "Hi" }]) }) as Agent<any, any, any>;
const graphOf = (id = "report", storage?: MemoryStorage) => new Graph({ id, state: { v: last(z.number().default(0)) }, storage }).node("a", () => ({ v: 1 })).edge("a", END).start("a");
const invalid = expect.objectContaining({ code: "InvalidConfiguration" });
/** A whole storage whose parts a test can look into. */
function storageOf() {
  const graphs = new MemoryGraphStore(), evals = new MemoryEvalStore(), memory = new MemoryStorage();
  return { graphs, evals, memory, storage: { state: vi.fn(() => memory.state()), graph: vi.fn(async () => graphs), evals: vi.fn(async () => evals) } };
}

it("one storage keeps what its Controllers, graphs and evals store", async () => {
  const { graphs, evals: evalStore, memory, storage } = storageOf(), agent = agentOf(), graph = graphOf(), evals = new Evals({ agents: [agent] });
  const controller = new Controller({ id: "desk", agent, storage: undefined }), beavory = new Beavory({ storage, controllers: [controller], graphs: [graph], evals });
  await runtimeFor(beavory).ready();
  // Opened at the start, so a taken table name is known before the first request.
  for (const open of Object.values(storage)) expect(open).toHaveBeenCalledTimes(1);
  const session = await controller.createSession({ id: "s" });
  await graph.run({}, { runId: "r" });
  await evals.datasets.create({ id: "d", agentId: agent.id });
  expect(await (await memory.state()).sessions.get(session.id)).not.toBeNull();
  expect(await graphs.get("report", "r")).toMatchObject({ status: "completed" });
  expect(await evalStore.getDataset("d")).not.toBeNull();
  expect(beavory.getGraph("report")).toBe(graph);
  expect(beavory.listGraphs()).toEqual([graph]);
  await beavory.shutdown();
});

it("opens only the parts that are used", async () => {
  const { storage } = storageOf(), beavory = new Beavory({ storage, agents: [agentOf()] }), graphOnly = new Beavory({ storage: { graph: storage.graph }, graphs: [graphOf()] });
  await runtimeFor(beavory).ready();
  await runtimeFor(graphOnly).ready();
  expect([storage.state, storage.graph, storage.evals].map(({ mock }) => mock.calls.length)).toEqual([0, 1, 0]);
  await Promise.all([beavory.shutdown(), graphOnly.shutdown()]);
});

it("without storage all share one memory, and an own storage wins", async () => {
  const own = new MemoryStorage(), [a, b, kept] = [graphOf("a"), graphOf("b"), graphOf("kept", own)];
  const beavory = new Beavory({ graphs: [a, b, kept] });
  for (const graph of [a, b, kept]) await graph.run({}, { runId: "r" });
  await expect(graphOf("kept", own).run({}, { runId: "r" })).rejects.toMatchObject({ code: "GraphRunConflict" });
  await beavory.shutdown();
});

it("a storage that cannot be used is refused when the Beavory is made", async () => {
  const { storage } = storageOf(), started = new Controller({ id: "early", agent: agentOf() });
  await started.initialize();
  expect(() => new Beavory({ storage, controllers: [started] })).toThrow(invalid);
  await new Beavory({ controllers: [started] }).shutdown();
  for (const wrong of [null, "db", { state: storage.state }]) expect(() => new Beavory({ storage: wrong as ServerStorage, graphs: [graphOf()] })).toThrow(invalid);
  const graph = graphOf();
  new Beavory({ storage, graphs: [graph] });
  expect(() => new Beavory({ storage: storageOf().storage, graphs: [graph] })).toThrow(invalid);
});

it("a Beavory that is refused has given its storage to nobody", async () => {
  const { storage } = storageOf(), started = new Controller({ id: "running", agent: agentOf() }), fresh = new Controller({ id: "fresh", agent: agentOf() }), graph = graphOf();
  await started.initialize();
  expect(() => new Beavory({ storage: storageOf().storage, controllers: [fresh, started], graphs: [graph] })).toThrow(invalid);
  const { state } = storageOf().storage;
  expect(() => new Beavory({ storage: { state }, controllers: [fresh], graphs: [graph] })).toThrow(invalid);
  await new Beavory({ storage, controllers: [fresh], graphs: [graph] }).shutdown();
  await started.dispose();
});

it("a part that cannot be opened fails the start", async () => {
  const taken = new Error("Table graph_runs is taken"), beavory = new Beavory({ storage: { graph: async () => { throw taken; } }, graphs: [graphOf()] });
  await expect(runtimeFor(beavory).ready()).rejects.toBe(taken);
  await beavory.shutdown();
});
