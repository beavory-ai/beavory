import { expect, it, vi } from "vitest";
import { MockModel } from "@beavory/core/testing";
import { Agent, BeavoryError, Controller, MemoryStorage, type AgentStorage } from "../src/index.js";
import { createMemoryBackend } from "../src/state/memory-backend.js";
import { STORAGE } from "../src/state/storage.js";
import { getThread } from "../src/state/thread-operations.js";

let ids = 0;
const agentOf = (text = "Hello") => new Agent({ id: `stored-${++ids}`, model: new MockModel([{ text }, { text }]) });
const invalid = expect.objectContaining({ code: "InvalidConfiguration" });
async function ask(controller: Controller, sessionId: string) {
  const session = await controller.createSession({ id: sessionId }), thread = await session.thread.create();
  await session.followUp("Hi");
  await vi.waitFor(() => expect(session.isIdle()).toBe(true));
  return thread.id;
}

it("keeps what a Controller stores in the storage it was given", async () => {
  const storage = new MemoryStorage(), first = new Controller({ id: "desk", agent: agentOf(), storage });
  await first.initialize();
  const threadId = await ask(first, "s");
  await first.dispose();
  const second = new Controller({ id: "desk", agent: agentOf(), storage });
  await second.initialize();
  expect((await (await storage.state()).threads.get(threadId))?.id).toBe(threadId);
  expect((await getThread(second, threadId))?.id).toBe(threadId);
  await second.dispose();
});

it("lets Controllers share a storage: one that shuts down leaves the others theirs, and writes nothing more", async () => {
  const storage = new MemoryStorage(), one = new Controller({ id: "one", agent: agentOf(), storage }), two = new Controller({ id: "two", agent: agentOf(), storage });
  await Promise.all([one.initialize(), two.initialize()]);
  const late = one.backend;
  await one.dispose();
  await expect(late.threads.list()).rejects.toMatchObject({ code: "Disposed" });
  await ask(two, "after");
  expect(await (await storage.state()).threads.list()).toHaveLength(1);
  await two.dispose();
});

it("opens the state part once, at initialize, and says why it could not", async () => {
  const state = vi.fn<AgentStorage["state"]>().mockRejectedValue(new BeavoryError("InvalidConfiguration", "Table sessions is taken")), setup = vi.fn();
  const controller = new Controller({ id: "refused", agent: agentOf(), storage: { state }, plugins: [{ id: "p", setup }] });
  expect(state).not.toHaveBeenCalled();
  await expect(controller.initialize()).rejects.toMatchObject({ message: "Table sessions is taken" });
  expect(state).toHaveBeenCalledTimes(1);
  expect(setup).not.toHaveBeenCalled();
  await controller.dispose();
});

it("takes a storage with only the state part, and refuses what is none", async () => {
  const backend = createMemoryBackend(), controller = new Controller({ id: "own", agent: agentOf(), storage: { state: async () => backend } });
  await controller.initialize();
  const threadId = await ask(controller, "s");
  expect(await backend.threads.get(threadId)).not.toBeNull();
  await controller.dispose();
  for (const storage of [{}, { state: backend }, null, "db"]) expect(() => new Controller({ id: "own", agent: agentOf(), storage: storage as never }), JSON.stringify(storage)?.slice(0, 20)).toThrow(invalid);
});

it("takes the storage of its Beavory unless it has its own", async () => {
  const [own, handed, other] = [new MemoryStorage(), new MemoryStorage(), new MemoryStorage()];
  const opened = async (controller: Controller) => {
    await controller.initialize();
    const threadId = await ask(controller, "s");
    await controller.dispose();
    for (const [name, storage] of Object.entries({ own, handed, other })) if (await (await storage.state()).threads.get(threadId)) return name;
    return "memory";
  };
  const withOwn = new Controller({ id: "a", agent: agentOf(), storage: own }), without = new Controller({ id: "b", agent: agentOf() }), alone = new Controller({ id: "c", agent: agentOf() });
  withOwn[STORAGE].use(handed, true)();
  without[STORAGE].use(handed, true)();
  without[STORAGE].use(handed, true)();
  expect(() => without[STORAGE].use(other, true)).toThrow(invalid);
  without[STORAGE].use(other, false)();
  expect([await opened(withOwn), await opened(without), await opened(alone)]).toEqual(["own", "handed", "memory"]);
});

it("refuses a storage whose state() gives no backend", async () => {
  for (const [id, part] of Object.entries({ nothing: undefined, empty: {} })) await expect(new Controller({ id, agent: agentOf(), storage: { state: async () => part as never } }).initialize()).rejects.toMatchObject({ code: "InvalidConfiguration" });
});

it("refuses a storage that comes after it started in memory", async () => {
  const controller = new Controller({ id: "early", agent: agentOf() });
  await controller.initialize();
  expect(() => controller[STORAGE].use(new MemoryStorage(), true)).toThrow(invalid);
  controller[STORAGE].use(new MemoryStorage(), false)();
  await controller.dispose();
});

it("lists only the Threads of the Session's own Agent when Agents share one storage", async () => {
  const storage = new MemoryStorage(), agents = [agentOf(), agentOf()];
  const controllers = agents.map((agent, index) => new Controller({ id: "shared-" + index, agent, storage }));
  try {
    await Promise.all(controllers.map((controller) => controller.initialize()));
    const [first, second] = await Promise.all(controllers.map((controller) => controller.createSession()));
    const listed = async (session: typeof first) => (await session!.thread.list()).items;
    const a = await first!.thread.create({ title: "first" }), before = (await listed(second)).map(({ id }) => id);
    expect(before).not.toContain(a.id);
    expect((await listed(first)).find(({ id }) => id === a.id)).toMatchObject({ agentId: agents[0]!.id });
    // Opening the Thread of another Agent by its id still works, and does not move it.
    await second!.thread.switch(a.id);
    expect((await listed(second)).map(({ id }) => id)).toEqual(before);
    const copy = await second!.thread.fork({ id: "copy" });
    expect((await listed(second)).find(({ id }) => id === copy.id)).toMatchObject({ agentId: agents[1]!.id, parentThreadId: a.id });
    expect((await listed(first)).map(({ id }) => id)).not.toContain(copy.id);
  } finally { await Promise.all(controllers.map((controller) => controller.dispose())); }
});
