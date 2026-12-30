import { describe, expect, it } from "vitest";
import { Agent, Controller } from "@beavory/core";
import { MockModel } from "@beavory/core/testing";
import { MongoDBStorage } from "../src/index.js";
import { testDatabase, TEST_TIMEOUT_MS, uri } from "./database-fixture.js";

const { newDatabase } = testDatabase();

it("refuses a wrong connection where it is written", () => {
  expect(() => new MongoDBStorage({ database: {} as never })).toThrow(expect.objectContaining({ code: "InvalidConfiguration" }));
});

describe.skipIf(!uri)("MongoDB storage (requires BEAVORY_TEST_MONGODB_URL)", { timeout: TEST_TIMEOUT_MS }, () => {
  it("creates the collections of a part when something first uses it, beside the application's own", async () => {
    const database = newDatabase(), storage = new MongoDBStorage({ database });
    await database.collection("users").insertOne({ name: "Ada" });
    const names = async () => (await database.listCollections({}, { nameOnly: true }).toArray()).map(({ name }) => name).sort();
    expect(await names()).toEqual(["users"]);
    const [first, second] = await Promise.all([storage.graph(), storage.graph()]);
    expect(second).toBe(first);
    expect(await names()).toEqual(expect.arrayContaining(["graph_runs", "users"]));
    expect(await names()).not.toContain("threads");
    await storage.state();
    await storage.evals();
    expect(await names()).toEqual(expect.arrayContaining(["eval_datasets", "threads", "users"]));
    expect(await database.collection("users").countDocuments()).toBe(1);
  });

  it("leaves a taken name alone, works beside it with a namespace, and opens again once it is free", async () => {
    const database = newDatabase(), storage = new MongoDBStorage({ database });
    await database.collection("threads").insertOne({ mine: true });
    await expect(storage.state()).rejects.toMatchObject({ code: "InvalidConfiguration", message: expect.stringMatching(/threads.*namespace/) });
    await new MongoDBStorage({ database, namespace: "beavory" }).state();
    expect((await database.listCollections({}, { nameOnly: true }).toArray()).filter(({ name }) => !name.startsWith("beavory_")).map(({ name }) => name)).toEqual(["threads"]);
    expect(await database.collection("threads").countDocuments()).toBe(1);
    await database.collection("threads").drop();
    await expect(storage.state()).resolves.toBeDefined();
  });

  it("two Controllers share it, and one that is disposed leaves it open for the other", async () => {
    const storage = new MongoDBStorage({ database: newDatabase() });
    const [first, second] = ["one", "two"].map((id) => new Controller({ id: `share-${id}`, agent: new Agent({ id: `share-${id}`, model: new MockModel([{ text: "hello" }]) }), storage }));
    await Promise.all([first!.initialize(), second!.initialize()]);
    await first!.dispose();
    await expect(second!.agent.generate("Hi")).resolves.toMatchObject({ status: "completed" });
    await second!.dispose();
  });
});
