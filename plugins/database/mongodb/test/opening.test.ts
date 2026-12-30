import { setTimeout as delay } from "node:timers/promises";
import { Collection, Db, MongoServerError, type CommandStartedEvent, type MongoClient } from "mongodb";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HumanMessage, MessageCodec, type CommitBatch } from "@beavory/core";
import { initialBatch } from "@beavory/core/testing/storage-conformance";
import { createMongoDBBackend } from "../src/backend.js";
import { createMongoDBGraphStore } from "../src/graph-store.js";
import { MongoDBVectorStore } from "../src/vector.js";
import { TEST_TIMEOUT_MS, testDatabase, uri } from "./database-fixture.js";

/** Everything an open may send when nothing is missing. */
const READS = ["hello", "listCollections", "listIndexes", "find", "getMore", "endSessions"];
const WRITERS = 3;
const COMMITS_PER_WRITER = 40;
const OPENS = 40;
const REPAIRS = 5;
const OPENING_CLIENTS = 6;
const EMPTY_DATABASES = 3;
/** An opening takes some 200 ms here; the application writes at moments spread over it. */
const MOMENTS = 25;
const MOMENT_MS = 12;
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
type Kind = (typeof KINDS)[number];
const COLLECTION = { state: "sessions", graph: "graph_steps", vector: "vector_collections" };
afterEach(() => { vi.restoreAllMocks(); });

/** The commands `client` sends from now on. */
function commandsOf(client: MongoClient): CommandStartedEvent[] {
  const events: CommandStartedEvent[] = [];
  client.on("commandStarted", (event) => events.push(event));
  return events;
}

const names = async (database: Db) => (await database.listCollections({}, { nameOnly: true }).toArray()).map(({ name }) => name).sort();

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

/** Runs `between` once, after a listing of the collections has been read and before the opening goes on, as soon as `ready`. */
function afterListing(between: () => Promise<unknown>, ready = () => true) {
  const listCollections = Db.prototype.listCollections;
  let done = false;
  vi.spyOn(Db.prototype, "listCollections").mockImplementation(function (this: Db, ...args: Parameters<Db["listCollections"]>) {
    const cursor = listCollections.apply(this, args);
    if (done || !ready()) return cursor;
    done = true;
    const toArray = cursor.toArray.bind(cursor);
    cursor.toArray = async () => {
      const infos = await toArray();
      await between();
      return infos;
    };
    return cursor;
  } as Db["listCollections"]);
  return () => done;
}

/** Fails the next `count` creations of a collection; the returned function tells how many are left. */
function failCreating(error: Error, count: number) {
  const createCollection = Db.prototype.createCollection;
  let left = count;
  vi.spyOn(Db.prototype, "createCollection").mockImplementation(async function (this: Db, ...args) {
    if (left > 0) {
      left--;
      throw error;
    }
    return createCollection.apply(this, args);
  });
  return () => left;
}

function serverError(message: string, code: number, transient: boolean) {
  const error = new MongoServerError({ message, code });
  if (transient) error.addErrorLabel("TransientTransactionError");
  return error;
}

describe.skipIf(!uri)("opening MongoDB storage (requires BEAVORY_TEST_MONGODB_URL)", { timeout: TEST_TIMEOUT_MS }, () => {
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
    if (kind === "vector") expect(commands.filter(({ command }) => command.find === "vector_collections").length).toBeGreaterThan(1);
  });

  it.each(KINDS)("sends every command of an open of %s storage to the primary, whatever the client prefers", async (kind) => {
    const client = newClient({ monitorCommands: true, readPreference: "secondaryPreferred" }), database = client.db(newName());
    const commands = commandsOf(client);
    await open[kind](database);
    await open[kind](database);
    expect(new Set(commands.map(({ commandName }) => commandName))).toContain("listCollections");
    // The driver turns "primary" into "primaryPreferred" on a direct connection.
    const others = commands.filter(({ command }) => !/^primary/.test(command.$readPreference?.mode ?? "primary"));
    expect(others.map(({ commandName, command }) => [commandName, command.$readPreference])).toEqual([]);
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
  });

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
  });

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
  });

  it("opens new storage while others commit, with no error on either side", async () => {
    const name = newName(), database = newClient().db(name), opener = newClient().db(name);
    await open.state(database);
    const opening = async () => {
      for (let index = 0; index < REPAIRS; index++) {
        const namespace = `n${index}`;
        await createMongoDBBackend({ database: opener, namespace });
        await createMongoDBGraphStore({ database: opener, namespace });
        await new MongoDBVectorStore({ database: opener, namespace, embedding }).info();
      }
    };
    const results = await Promise.allSettled([
      opening(), ...Array.from({ length: WRITERS }, (_, index) => write(database, `t${index}`, COMMITS_PER_WRITER)),
    ]);
    expect(results.filter(({ status }) => status === "rejected")).toEqual([]);
  });

  it("leaves Beavory's complete set or only the application's collection, whenever the application writes", async () => {
    const client = newClient(), application = newClient(), complete = newDatabase();
    await open.state(complete);
    const all = await names(complete), seen = new Set<string>();
    for (let moment = 0; moment < MOMENTS; moment++) {
      const name = newName(), database = client.db(name);
      const [opened] = await Promise.allSettled([
        open.state(database), delay(moment * MOMENT_MS).then(() => application.db(name).collection("sessions").insertOne({ mine: true })),
      ]);
      seen.add(opened.status);
      if (opened.status === "rejected") expect(opened.reason).toMatchObject({ code: "InvalidConfiguration", message: expect.stringContaining(`"sessions"`) });
      expect(await names(database)).toEqual(opened.status === "fulfilled" ? all : ["sessions"]);
      if (opened.status === "rejected") expect(await database.collection("sessions").indexes()).toHaveLength(1);
    }
    expect(seen).toContain("rejected");
  });

  describe.each(KINDS)("%s storage", (kind) => {
    const refused = {
      name: kind === "vector" ? "BeavoryRagError" : "BeavoryError", code: "InvalidConfiguration",
      message: expect.stringMatching(new RegExp(`"${COLLECTION[kind]}".*namespace option`)),
    };
    it.each<[string, (database: Db) => Promise<unknown>]>([
      ["a document", (database) => database.collection(COLLECTION[kind]).insertOne({ mine: true })],
      ["an empty collection", (database) => database.createCollection(COLLECTION[kind])],
      ["a view", (database) => database.createCollection(COLLECTION[kind], { viewOn: "posts", pipeline: [] })],
    ])("names the application's name taken between the check and the creation by %s, and leaves nothing of its own", async (_what, create) => {
      const name = newName(), database = newClient().db(name), application = newClient().db(name);
      beforeCreating(COLLECTION[kind], () => create(application));
      await expect(open[kind](database)).rejects.toMatchObject(refused);
      expect((await names(database)).filter((name) => name !== "system.views")).toEqual([COLLECTION[kind]]);
    });

    it("opens when another client created everything between the check and the creation", async () => {
      const name = newName(), database = newClient().db(name), other = newClient().db(name);
      beforeCreating(COLLECTION[kind], () => open[kind](other));
      await open[kind](database);
      expect(await database.collection("schema").countDocuments()).toBe(1);
    });

    it("looks again when another client created everything in the middle of its check", async () => {
      const name = newName(), database = newClient().db(name), other = newClient().db(name);
      // Another kind made the schema collection, so the marker is read after the names were listed.
      await open[kind === "graph" ? "state" : "graph"](database);
      const done = afterListing(() => open[kind](other));
      await open[kind](database);
      expect(done()).toBe(true);
    });

    it.each([
      ["WriteConflict", serverError("Write conflict", 112, true)], ["NamespaceExists", serverError("Collection already exists", 48, false)],
    ])("opens when two rounds end with %s and another client creates everything during the next look", async (_name, error) => {
      const name = newName(), database = newClient().db(name), other = newClient().db(name);
      await open[kind === "graph" ? "state" : "graph"](database);
      const left = failCreating(error, 2);
      afterListing(() => open[kind](other), () => left() === 0);
      await open[kind](database);
      expect(left()).toBe(0);
    });

    it("leaves nothing when its transaction fails in the middle, and opens the next time", async () => {
      const database = newDatabase(), failure = Error("lost"), createIndexes = Collection.prototype.createIndexes;
      const spy = vi.spyOn(Collection.prototype, "createIndexes").mockImplementation(async function (this: Collection, ...args) {
        await createIndexes.apply(this, args);
        throw failure;
      });
      await expect(open[kind](database)).rejects.toBe(failure);
      expect(await names(database)).toEqual([]);
      spy.mockRestore();
      await open[kind](database);
    });

    it("tries again when the server gives up waiting for a lock", async () => {
      const left = failCreating(serverError("Unable to acquire lock within 5ms", 24, true), 2);
      await open[kind](newDatabase());
      expect(left()).toBe(0);
    });

    it("gives up with a configuration error when the server keeps saying that a name is taken", async () => {
      const error = serverError("Collection already exists", 48, false);
      failCreating(error, Infinity);
      await expect(open[kind](newDatabase())).rejects.toMatchObject({ code: "InvalidConfiguration", message: expect.stringContaining("already exists") });
    });
  });

  it("names an index taken between the check and the creation", async () => {
    const database = newDatabase(), createIndexes = Collection.prototype.createIndexes;
    await open.state(database);
    await database.collection("commits").dropIndex("threadId_1");
    let done = false;
    vi.spyOn(Collection.prototype, "createIndexes").mockImplementation(async function (this: Collection, ...args) {
      if (!done) {
        done = true;
        await createIndexes.call(this, [{ key: { other: 1 }, name: "threadId_1" }]);
      }
      return createIndexes.apply(this, args);
    });
    await expect(open.state(database)).rejects.toMatchObject({ code: "InvalidConfiguration", message: expect.stringMatching(/"commits".*"threadId_1"/) });
  });

  it.each<[Kind, string, string]>([
    ["state", "checkpoints", "threadId_1_revision_1"], ["vector", "v_", "sequence"],
  ])("tries a unique index of %s storage over duplicate data in %s only once, and names it", async (kind, start, index) => {
    const client = newClient({ monitorCommands: true }), database = client.db(newName());
    await open[kind](database);
    const name = (await names(database)).find((name) => name.startsWith(start))!;
    await database.collection(name).dropIndex(index);
    await database.collection(name).insertMany([{ threadId: "t", revision: 1, sequence: 1 }, { threadId: "t", revision: 1, sequence: 1 }]);
    const commands = commandsOf(client);
    await expect(open[kind](database)).rejects.toMatchObject({
      code: "InvalidConfiguration", message: expect.stringMatching(new RegExp(`"${index}".*"${name}"`)), cause: kind === "vector" ? { cause: { code: 11000 } } : { code: 11000 },
    });
    expect(commands.filter(({ commandName }) => commandName === "createIndexes")).toHaveLength(1);
  });

  it("reports a configuration error, not the driver's, when an index can never be created", async () => {
    const database = newDatabase();
    // One text index per collection: the same key with other options, under another name.
    await open.vector(database);
    const store = vectors(database), name = (await database.listCollections({ name: /^v_/ }).toArray())[0]!.name;
    await database.collection(name).createIndex({ text: "text" }, { name: "mine", default_language: "english" });
    await expect(store.searchNative("text")).rejects.toMatchObject({ name: "BeavoryRagError", code: "InvalidConfiguration" });
  });
});
