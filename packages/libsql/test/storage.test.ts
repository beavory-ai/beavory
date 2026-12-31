import { expect, it, vi } from "vitest";
import { Agent, Controller } from "@beavory/core";
import { MockModel } from "@beavory/core/testing";
import { Evals } from "@beavory/evals";
import { END, Graph } from "@beavory/graph";
import { Beavory } from "@beavory/server";
import type Libsql from "libsql";
import { LibsqlStorage } from "../src/index.js";
import { createTestDatabase } from "./database-fixture.js";

const tables = (database: Libsql.Database) => (database.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as { name: string }[]).map(({ name }) => name);
const app = (ids: string) => {
  const agent = new Agent({ id: `${ids}-agent`, model: new MockModel([{ text: "hello" }]) });
  return {
    agent, controller: new Controller({ id: `${ids}-controller`, agent }), evals: new Evals({ agents: [agent] }),
    graph: new Graph({ id: `${ids}-graph`, state: {} }).node("a", () => ({})).edge("a", END).start("a"),
  };
};

it("keeps a server's conversations, graph runs and datasets beside the application's own tables", async () => {
  const database = createTestDatabase(":memory:");
  database.exec("CREATE TABLE users(id INTEGER PRIMARY KEY,name TEXT); INSERT INTO users VALUES(1,'Ada')");
  const close = vi.spyOn(database, "close"), storage = new LibsqlStorage({ database }), { controller, graph, evals } = app("beside");
  const beavory = new Beavory({ storage, controllers: [controller], graphs: [graph], evals });
  await beavory.listen(0);
  try {
    const session = await controller.createSession({ id: "s" });
    await session.thread.create();
    const { runId } = await graph.run({});
    await evals.datasets.create({ id: "d", agentId: "beside-agent" });
    expect((await (await storage.state()).threads.list())).toHaveLength(1);
    expect(await (await storage.graph()).get("beside-graph", runId)).toMatchObject({ status: "completed" });
    expect(await (await storage.evals()).getDataset("d")).toMatchObject({ id: "d" });
    expect(database.prepare("SELECT name FROM users").all()).toEqual([{ name: "Ada" }]);
  } finally { await beavory.shutdown(); }
  expect(close).not.toHaveBeenCalled();
});

it("creates the tables of a part only when something uses it", async () => {
  const database = createTestDatabase(":memory:"), storage = new LibsqlStorage({ database });
  expect(tables(database)).toEqual([]);
  await storage.graph();
  expect(tables(database).sort()).toEqual(["graph_agents", "graph_runs", "graph_steps"]);
});

it("opens a part once for everyone and again after a failed opening", async () => {
  const database = createTestDatabase(":memory:"), storage = new LibsqlStorage({ database });
  for (const part of ["state", "graph", "evals"] as const) {
    const [first, second] = await Promise.all([storage[part](), storage[part]()]);
    expect(second).toBe(first);
  }
  const failing = vi.fn().mockImplementationOnce(() => { throw new Error("disk I/O error"); }).mockImplementation(database.prepare.bind(database));
  const retried = new LibsqlStorage({ database: { prepare: failing, exec: database.exec.bind(database) } as unknown as Libsql.Database });
  await expect(retried.state()).rejects.toThrow("disk I/O error");
  await expect(retried.state()).resolves.toBeDefined();
});

it("refuses every write while the application holds a transaction open, instead of losing it with a rollback", async () => {
  const database = createTestDatabase(":memory:"), storage = new LibsqlStorage({ database });
  const state = await storage.state(), graphs = await storage.graph(), evals = await storage.evals(), lease = await state.ownership.acquire({ threadId: "t", ownerToken: "o", ttlMs: 60_000 });
  database.exec("BEGIN");
  for (const write of [
    () => state.records.append({ namespace: "n", id: "r", data: {} }), () => state.ownership.release(lease),
    () => graphs.create({ graphId: "g", runId: "r", input: {} }), () => evals.createDataset({ id: "d", agentId: "a" } as never),
  ]) await expect(write()).rejects.toThrow(/transaction/);
  database.exec("ROLLBACK");
  expect(await state.records.append({ namespace: "n", id: "r", data: {} })).toMatchObject({ id: "r" });
});

it("two Controllers share it, and one that is disposed leaves it open for the other", async () => {
  const storage = new LibsqlStorage({ database: createTestDatabase(":memory:") });
  const [first, second] = ["one", "two"].map((id) => new Controller({ id: `share-${id}`, agent: new Agent({ id: `share-${id}`, model: new MockModel([{ text: "hello" }]) }), storage }));
  await Promise.all([first!.initialize(), second!.initialize()]);
  await first!.dispose();
  await expect(second!.agent.generate("Hi")).resolves.toMatchObject({ status: "completed" });
  await second!.dispose();
});

it("refuses a wrong connection or namespace where it is written", () => {
  expect(() => new LibsqlStorage({ database: {} as never })).toThrow(expect.objectContaining({ code: "InvalidConfiguration" }));
  expect(() => new LibsqlStorage({ database: createTestDatabase(":memory:"), namespace: "No" })).toThrow(expect.objectContaining({ code: "InvalidConfiguration" }));
});
