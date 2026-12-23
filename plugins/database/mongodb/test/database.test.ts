import { describe, expect, it, vi } from "vitest";
import { MongoServerError, type Db } from "mongodb";
import { createMongoDBBackend } from "../src/index.js";
import { openDatabase } from "../src/database.js";
import { transaction } from "../src/transaction.js";
import { initializeGraphSchema } from "../src/schema.js";

function database() {
  const rows = new Map<string, Map<string, any>>();
  const created = new Set<string>();
  const collections = new Map<string, any>();
  const session = {
    startTransaction: vi.fn(), commitTransaction: vi.fn().mockResolvedValue(undefined),
    withTransaction: vi.fn(async (action: () => Promise<unknown>) => action()),
    endSession: vi.fn().mockResolvedValue(undefined),
  };
  const client = {
    startSession: vi.fn(() => session),
    connect: vi.fn(),
    close: vi.fn(),
  };
  const db = {
    client,
    command: vi.fn().mockResolvedValue({ setName: "replica" }),
    createCollection: vi.fn(async (name: string) => { created.add(name); }),
    listCollections: vi.fn(({ name }: { name: { $in: string[] } }) => ({
      toArray: async () => name.$in.filter((name) => created.has(name)).map((name) => ({ name, type: "collection", options: {} })),
    })),
    collection: vi.fn((name: string) => {
      if (!collections.has(name)) {
        const data = new Map<string, any>(), indexes: any[] = [];
        rows.set(name, data);
        collections.set(name, {
          collectionName: name,
          createIndex: vi.fn().mockResolvedValue(undefined),
          indexes: vi.fn(async () => indexes),
          createIndexes: vi.fn(async (added: any[]) => { indexes.push(...added); }),
          findOne: vi.fn(async ({ _id }: { _id: string }) => data.get(_id) ?? null),
          find: vi.fn(() => ({ limit: () => ({ toArray: async () => [...data.values()] }) })),
          insertOne: vi.fn(async (row: any) => { data.set(row._id, row); }),
        });
      }
      return collections.get(name);
    }),
  };
  return { db: db as unknown as Db, client, session, rows, collections };
}

describe("borrowed MongoDB database", () => {
  it("rejects schema setup only after every collection's DDL has settled", async () => {
    for (const [setup, failing, slow] of [
      [(db: Db) => createMongoDBBackend({ database: db }), "commits", "threads"],
      [(db: Db) => initializeGraphSchema(openDatabase({ database: db })), "graph_steps", "graph_runs"],
    ] as const) {
      const { db } = database();
      // database()'s collections are mocks; the Db type would hide their mock methods.
      const mock = (name: string) => db.collection(name) as unknown as Record<"createIndexes", ReturnType<typeof vi.fn>>;
      const denied = new MongoServerError({ message: "denied", code: 13 });
      mock(failing).createIndexes.mockRejectedValue(denied);
      let finish!: () => void;
      mock(slow).createIndexes.mockReturnValue(new Promise((done) => { finish = () => done([]); }));
      let settled = false;
      const result = setup(db).finally(() => { settled = true; });
      result.catch(() => { });
      await vi.waitFor(() => expect(mock(slow).createIndexes).toHaveBeenCalled());
      await new Promise((done) => setTimeout(done, 20));
      expect(settled, failing).toBe(false);
      finish();
      await expect(result).rejects.toBe(denied);
    }
  });

  it("opens a synchronous facade without database I/O", () => {
    const { db, client } = database();
    expect(openDatabase({ database: db, namespace: "agent" })).toEqual({ database: db, prefix: "agent_" });
    expect(db.command).not.toHaveBeenCalled();
    expect(db.collection).not.toHaveBeenCalled();
    expect(db.createCollection).not.toHaveBeenCalled();
    expect(client.startSession).not.toHaveBeenCalled();
  });

  it("preserves native duplicate errors while state maps them after cleanup", async () => {
    const { db, session, collections } = database();
    const backend = await createMongoDBBackend({ database: db });
    const duplicate = new MongoServerError({ message: "duplicate", code: 11000 });
    session.endSession.mockRejectedValue(new Error("cleanup"));
    await expect(transaction(openDatabase({ database: db }), async () => { throw duplicate; })).rejects.toBe(duplicate);
    collections.get("checkpoints").findOne.mockRejectedValueOnce(duplicate);
    await expect(backend.checkpoints.get("missing")).rejects.toMatchObject({ code: "CommitConflict" });
    // One for the opening, one for each transaction.
    expect(session.endSession).toHaveBeenCalledTimes(3);
  });

  it("reports cleanup failure after successful work and preserves other failures", async () => {
    const { db, session } = database();
    const facade = openDatabase({ database: db });
    const cleanup = new Error("cleanup"), original = new Error("read failed");
    session.endSession.mockRejectedValue(cleanup);
    await expect(transaction(facade, async () => 1)).rejects.toBe(cleanup);
    await expect(transaction(facade, async () => { throw original; })).rejects.toBe(original);
  });

  it("uses the supplied database and namespaces every collection including metadata", async () => {
    const { db, client, collections, rows } = database();
    const first = await createMongoDBBackend({ database: db });
    const second = await createMongoDBBackend({ database: db, namespace: "agent_state" });
    rows.get("threads")!.set("thread", { body: JSON.stringify({ id: "default" }) });
    rows.get("agent_state_threads")!.set("thread", { body: JSON.stringify({ id: "namespaced" }) });
    expect(await first.threads.get("thread")).toEqual({ id: "default" });
    expect(await second.threads.get("thread")).toEqual({ id: "namespaced" });
    const names = [...collections.keys()];
    const defaults = names.filter((name) => !name.startsWith("agent_state_"));
    expect(defaults).toHaveLength(9);
    expect(names.filter((name) => name.startsWith("agent_state_"))).toEqual(
      defaults.map((name) => `agent_state_${name}`),
    );
    rows.get("schema")!.get("state")!.version = 99;
    await expect(createMongoDBBackend({ database: db })).rejects.toMatchObject({ code: "InvalidConfiguration" });
    await expect(createMongoDBBackend({ database: db, namespace: "agent_state" })).resolves.toBeDefined();
    await first.close();
    await first.close();
    await second.close();
    expect(client.connect).not.toHaveBeenCalled();
    expect(client.close).not.toHaveBeenCalled();
  });

  it.each(["", "with-dash", "a.b", "a$b", "a b", "é", "1first", "a".repeat(64)])(
    "rejects invalid namespace %j before accessing the database", async (namespace) => {
      const { db } = database();
      await expect(createMongoDBBackend({ database: db, namespace })).rejects.toMatchObject({ code: "InvalidConfiguration" });
      expect(db.command).not.toHaveBeenCalled();
      expect(db.collection).not.toHaveBeenCalled();
    },
  );

  it("retains the client and original driver error when initialization fails", async () => {
    const { db, client } = database();
    const error = new MongoServerError({ message: "denied", code: 13 });
    vi.mocked(db.command).mockRejectedValueOnce(error);
    await expect(createMongoDBBackend({ database: db })).rejects.toBe(error);
    expect(client.close).not.toHaveBeenCalled();
  });

  it.each(["_", "a".repeat(63)])("accepts boundary namespace %j", async (namespace) => {
    const { db } = database();
    await expect(createMongoDBBackend({ database: db, namespace })).resolves.toBeDefined();
  });

  it("does not modify application collections", async () => {
    const { db, rows } = database();
    const application = db.collection("application");
    rows.get("application")!.set("settings", { theme: "dark" });
    await createMongoDBBackend({ database: db, namespace: "agent_state" });
    expect(rows.get("application")!.get("settings")).toEqual({ theme: "dark" });
    expect(application.createIndex).not.toHaveBeenCalled();
    expect(application.createIndexes).not.toHaveBeenCalled();
  });

  it("leaves the client open after collection creation fails", async () => {
    const { db, client } = database();
    const error = new MongoServerError({ message: "create denied", code: 13 });
    vi.mocked(db.createCollection).mockRejectedValueOnce(error);
    await expect(createMongoDBBackend({ database: db })).rejects.toBe(error);
    expect(client.close).not.toHaveBeenCalled();
  });

  it("ends its transaction sessions on success and failure without closing the client", async () => {
    const { db, client, session, collections } = database();
    const backend = await createMongoDBBackend({ database: db });
    expect(await backend.checkpoints.get("missing")).toBeNull();
    expect(client.startSession).toHaveBeenCalledTimes(2);
    expect(session.endSession).toHaveBeenCalledTimes(2);
    const error = new MongoServerError({ message: "read failed", code: 13 });
    collections.get("checkpoints").findOne.mockRejectedValueOnce(error);
    await expect(backend.checkpoints.get("missing")).rejects.toBe(error);
    expect(session.endSession).toHaveBeenCalledTimes(3);
    await backend.close();
    expect(client.close).not.toHaveBeenCalled();
  });
});
