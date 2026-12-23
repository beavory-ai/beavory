import { Collection, Db, type CommandStartedEvent, type MongoClient } from "mongodb";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HumanMessage, MessageCodec, type CommitBatch } from "@tessar/core";
import { initialBatch } from "@tessar/core/testing/storage-conformance";
import { createMongoDBBackend } from "../src/index.js";
import { createMongoDBGraphStore } from "../src/graph.js";
import { MongoDBVectorStore } from "../src/vector.js";
import { testDatabase, uri } from "./database-fixture.js";

/** Everything an open may send when nothing is missing. */
const READS = ["hello", "listCollections", "listIndexes", "find", "getMore", "endSessions"];
const WRITERS = 3;
const COMMITS_PER_WRITER = 40;
const OPENS = 40;
const REPAIRS = 5;
const OPENING_CLIENTS = 3;
const EMPTY_DATABASES = 4;
const { newClient, newName, newDatabase } = testDatabase();
const embedding = {
  ref: { providerId: "fixture", modelId: "model" },
  embedDocuments: async (input: readonly unknown[]) => input.map(() => [1, 0]),
  embedQuery: async () => [1, 0],
};
const content = { text: "text", format: "text" as const, metadata: {} };
const vectors = (database: Db) => new MongoDBVectorStore({ database, embedding });
const open = {
  state: (database: Db): Promise<unknown> => createMongoDBBackend({ database }),
  graph: (database: Db): Promise<unknown> => createMongoDBGraphStore({ database }),
  vector: (database: Db): Promise<unknown> => vectors(database).info(),
};
const KINDS = ["state", "graph", "vector"] as const;
const COLLECTION = { state: "sessions", graph: "graph_steps", vector: "vector_collections" };
const MARKER = { state: "state", graph: "graph", vector: "vectors" };
afterEach(() => { vi.restoreAllMocks(); });

/** The commands `client` sends from now on. */
function commandsOf(client: MongoClient): CommandStartedEvent[] {
  const events: CommandStartedEvent[] = [];
  client.on("commandStarted", (event) => events.push(event));
  return events;
}

/** `count` commits of one message each on a Thread of its own. */
async function write(database: Db, threadId: string, count: number) {
  const backend = await createMongoDBBackend({ database });
  const lease = await backend.ownership.acquire({ threadId, ownerToken: "owner", ttlMs: 60000 });
  let batch: CommitBatch = initialBatch(threadId);
  for (let index = 0; index < count; index++) {
    await backend.commits.commit(batch, lease);
    batch = {
      ...batch, commitId: `${threadId}-${index}`, expectedRevision: index + 1,
      checkpoint: { ...batch.checkpoint, id: `${threadId}-cp-${index}`, parentCheckpointId: batch.checkpoint.id, revision: index + 2 },
      messages: { keep: index, append: [MessageCodec.encode(new HumanMessage("text"))], openToolCalls: false },
    };
  }
}

/** Runs `before` once, ahead of the first creation of the collection `name`. */
function beforeCreating(name: string, before: () => Promise<unknown>) {
  const createCollection = Db.prototype.createCollection;
  let done = false;
  vi.spyOn(Db.prototype, "createCollection").mockImplementation(async function (this: Db, ...args) {
    if (!done && args[0] === name) {
      done = true;
      await before();
    }
    return createCollection.apply(this, args);
  });
}

describe.skipIf(!uri)("opening MongoDB storage (requires TESSAR_TEST_MONGODB_URL)", () => {
  it.each(KINDS)("only reads, from the primary, when %s storage opens on its own collections", async (kind) => {
    const client = newClient({ monitorCommands: true, readPreference: "secondaryPreferred" }), database = client.db(newName());
    await open[kind](database);
    if (kind === "vector") {
      await vectors(database).insert([content]);
      await vectors(database).searchNative("text");
    }
    const commands = commandsOf(client);
    await open[kind](database);
    if (kind === "vector") expect(await vectors(database).searchNative("text")).toHaveLength(1);
    expect(commands.length).toBeGreaterThan(0);
    expect(commands.filter(({ commandName }) => !READS.includes(commandName) && commandName !== "aggregate")).toEqual([]);
    // The driver turns "primary" into "primaryPreferred" on a direct connection.
    const secondary = commands.filter(({ command }) => (command.find === "schema" || command.listIndexes) && !/^primary/.test(command.$readPreference?.mode ?? "primary"));
    expect(secondary).toEqual([]);
  });

  it("creates only an index that is missing", async () => {
    const client = newClient({ monitorCommands: true }), database = client.db(newName());
    await open.state(database);
    await database.collection("versions").dropIndex("kind_1_id_1_toRevision_1");
    const commands = commandsOf(client);
    await open.state(database);
    expect(commands.filter(({ commandName }) => !READS.includes(commandName)).map(({ command }) => [command.createIndexes, command.indexes.map(({ name }: { name: string }) => name)])).toEqual(
      [["versions", ["kind_1_id_1_toRevision_1"]]]);
  });

  it("accepts a needed index under another name", async () => {
    const database = newDatabase();
    await open.state(database);
    await database.collection("commits").dropIndex("threadId_1");
    await database.collection("commits").createIndex({ threadId: 1 }, { name: "mine" });
    await open.state(database);
    expect((await database.collection("commits").indexes()).map(({ name }) => name)).toEqual(["_id_", "mine"]);
  });

  it("lets several clients open state, graph and vector storage in the same empty databases at once", async () => {
    const clients = Array.from({ length: OPENING_CLIENTS }, () => newClient());
    for (let index = 0; index < EMPTY_DATABASES; index++) {
      const name = newName();
      const results = await Promise.allSettled(clients.flatMap((client) => KINDS.map((kind) => open[kind](client.db(name)))));
      expect(results.filter(({ status }) => status === "rejected")).toEqual([]);
    }
  }, 60000);

  it("opens again and again while others commit, with no error on either side", async () => {
    const name = newName(), database = newClient().db(name), opener = newClient().db(name);
    for (const kind of KINDS) await open[kind](database);
    const opening = async () => {
      for (let index = 0; index < OPENS; index++) for (const kind of KINDS) await open[kind](opener);
    };
    const results = await Promise.allSettled([
      opening(), ...Array.from({ length: WRITERS }, (_, index) => write(database, `t${index}`, COMMITS_PER_WRITER)),
    ]);
    expect(results.filter(({ status }) => status === "rejected")).toEqual([]);
  }, 60000);

  it("creates missing indexes of several collections while others commit, with no error on either side", async () => {
    const name = newName(), database = newClient().db(name), openers = [newClient().db(name), newClient().db(name)];
    await open.state(database);
    const repairing = async () => {
      for (let index = 0; index < REPAIRS; index++) {
        await database.collection("versions").dropIndex("kind_1_id_1_toRevision_1");
        await database.collection("commits").dropIndex("threadId_1");
        await Promise.all(openers.map((opener) => open.state(opener)));
        expect(await database.collection("versions").indexExists("kind_1_id_1_toRevision_1")).toBe(true);
        expect(await database.collection("commits").indexExists("threadId_1")).toBe(true);
      }
    };
    const results = await Promise.allSettled([
      repairing(), ...Array.from({ length: WRITERS }, (_, index) => write(database, `t${index}`, COMMITS_PER_WRITER)),
    ]);
    expect(results.filter(({ status }) => status === "rejected")).toEqual([]);
  }, 60000);

  describe.each(KINDS)("%s storage whose names are checked while others create them", (kind) => {
    const refused = {
      name: kind === "vector" ? "TessarRagError" : "TessarError", code: "InvalidConfiguration",
      message: expect.stringMatching(new RegExp(`"${COLLECTION[kind]}".*namespace option`)),
    };
    // createCollection reports NamespaceExists only for other options: since MongoDB 7 it accepts an identical collection.
    it.each<[string, (database: Db) => Promise<unknown>]>([
      ["a collection with a document", (database) => database.collection(COLLECTION[kind]).insertOne({ mine: true })],
      ["a view", (database) => database.createCollection(COLLECTION[kind], { viewOn: "posts", pipeline: [] })],
    ])("names the application's name taken between the check and the creation by %s", async (_what, create) => {
      const database = newDatabase();
      beforeCreating(COLLECTION[kind], () => create(database));
      await expect(open[kind](database)).rejects.toMatchObject(refused);
      expect(await database.collection("schema").countDocuments()).toBe(0);
      const [info] = await database.listCollections({ name: COLLECTION[kind] }).toArray();
      if (info!.type === "collection") expect(await database.collection(COLLECTION[kind]).indexes()).toHaveLength(1);
    });

    it("opens when another client created everything and wrote data meanwhile", async () => {
      const name = newName(), database = newClient().db(name), other = newClient().db(name);
      beforeCreating(COLLECTION[kind], async () => {
        await open[kind](other);
        if (kind === "vector") await vectors(other).insert([content]);
        if (kind === "state") await write(other, "t1", 2);
      });
      await open[kind](database);
      expect(await database.collection<{ _id: string }>("schema").countDocuments({ _id: MARKER[kind] })).toBe(1);
    });

    it("sees the marker of another client whose data it has just read", async () => {
      const name = newName(), database = newClient().db(name), other = newClient().db(name);
      const find = Collection.prototype.findOne;
      let done = false;
      // The marker is read, then the other client opens and writes, and only then the documents are looked at.
      await database.createCollection(COLLECTION[kind]);
      vi.spyOn(Collection.prototype, "findOne").mockImplementation(async function (this: Collection, ...args) {
        if (!done && this.collectionName === COLLECTION[kind]) {
          done = true;
          await open[kind](other);
          if (kind === "state") await createMongoDBBackend({ database: other }).then((backend) => backend.sessions.compareAndSet({
            id: "session", agentId: "agent", scope: {}, metadata: {}, selectedThreadId: null, selectedModel: { ref: { providerId: "test", modelId: "test" } },
            revision: 1, createdAt: "2026-01-01", updatedAt: "2026-01-01",
          }, 0));
          if (kind === "graph") {
            const store = await createMongoDBGraphStore({ database: other }), run = await store.create({ graphId: "g", input: null });
            await store.step("g", run.runId, run.version, { index: 0, nodes: [], updates: {}, state: {} });
          }
        }
        return find.apply(this, args) as never;
      });
      await open[kind](database);
      expect(done).toBe(true);
    });
  });

  it("names an index taken between the check and the creation", async () => {
    const database = newDatabase(), createIndexes = Collection.prototype.createIndexes;
    let done = false;
    vi.spyOn(Collection.prototype, "createIndexes").mockImplementation(async function (this: Collection, ...args) {
      if (!done && this.collectionName === "commits") {
        done = true;
        await createIndexes.call(this, [{ key: { other: 1 }, name: "threadId_1" }]);
      }
      return createIndexes.apply(this, args);
    });
    await expect(open.state(database)).rejects.toMatchObject({ code: "InvalidConfiguration", message: expect.stringMatching(/"commits".*"threadId_1"/) });
  });

  it("reports a configuration error, not the driver's, when an index can never be created", async () => {
    const database = newDatabase();
    // One text index per collection: the same key with other options, under another name.
    await open.vector(database);
    const store = vectors(database), name = (await database.listCollections({ name: /^v_/ }).toArray())[0]!.name;
    await database.collection(name).createIndex({ text: "text" }, { name: "mine", default_language: "english" });
    await expect(store.searchNative("text")).rejects.toMatchObject({ name: "TessarRagError", code: "InvalidConfiguration" });
  });
});
