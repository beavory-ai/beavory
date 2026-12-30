import { describe, expect, it } from "vitest";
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
});
