import { expect, it, vi } from "vitest";
import {
  Agent,
  Controller,
  createMemoryBackend,
  type Plugin,
} from "../src/index.js";
import { MockRuntime } from "../src/testing/mock-runtime.js";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

it("makes no profile request when a Controller with a metadata provider starts, creates a Session and switches", async () => {
  const fetch = vi.spyOn(globalThis, "fetch");
  const resolve = vi.fn(async () => ({ name: "remote" }));
  try {
    const h = await MockRuntime.create({
      plugins: [{
        id: "described",
        setup(beavory) {
          beavory.models.register({
            id: "described",
            create: (modelId) => ({ ref: { providerId: "described", modelId }, validate() { }, async *stream() { } }),
            metadata: { resolve },
          });
        },
      }],
    });
    try {
      const session = await h.controller.createSession();
      await session.model.switch("described/other");
      session.model.list();
      session.model.info();
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(fetch).not.toHaveBeenCalled();
      expect(resolve).not.toHaveBeenCalled();
    } finally { await h.dispose(); }
  } finally { fetch.mockRestore(); }
});

it("keeps no model data or models.dev access in core's source", async () => {
  const root = fileURLToPath(new URL("../src", import.meta.url));
  const files = await readdir(root, { recursive: true });
  expect(files.filter((file) => file.includes("catalog"))).toEqual([]);
  for (const file of files.filter((file) => file.endsWith(".ts")))
    expect(await readFile(join(root, file), "utf8"), file).not.toMatch(/models\.dev|catalog\.snapshot\.json/);
});

it("closes live Session handles before disposing plugins and permits repeated Session disposal", async () => {
  const seen: string[] = [];
  const h = await MockRuntime.create({
    plugins: [{
      id: "lifecycle", setup(beavory) {
        beavory.hook("session.closed", () => { seen.push("session.closed"); });
        beavory.defer(() => { seen.push("plugin.disposed"); });
      }
    }]
  });
  const session = await h.controller.createSession();
  session.subscribe("session.closed", () => { seen.push("subscriber.closed"); });
  await h.dispose();
  expect(session.isDisposed()).toBe(true);
  expect(session.state.get().status).toBe("closed");
  expect(session.followUp.count()).toBe(0);
  await expect(session.dispose()).resolves.toBeUndefined();
  expect(seen).toEqual(["subscriber.closed", "session.closed", "plugin.disposed"]);
});
it("requires explicit IDs and binds an Agent to exactly one Controller", async () => {
  expect(
    () => new Agent({ id: "", model: { providerId: "test", modelId: "test" } }),
  ).toThrow();
  const agent = new Agent({
    id: "a",
    model: { providerId: "test", modelId: "test" },
  });
  expect(() => new Controller({ id: "", agent })).toThrow();
  const controller = new Controller({ id: "r", agent });
  try {
    expect(() => new Controller({ id: "other", agent })).toThrow();
  } finally {
    await controller.dispose();
  }
});
it("initializes once and rolls back failed setup in reverse order", async () => {
  const log: string[] = [];
  const plugin = (id: string): Plugin => ({
    id,
    setup(beavory) {
      log.push(id);
      beavory.defer(() => {
        log.push("close:" + id);
      });
    },
  });
  const plugins = [plugin("a"), plugin("b")];
  const controller = new Controller({
    id: "r",
    agent: new Agent({
      id: "a",
      model: { providerId: "test", modelId: "test" },
    }),
    plugins,
  });
  plugins.push(plugin("not-initial"));
  const one = controller.initialize(),
    two = controller.initialize();
  expect(one).toBe(two);
  await Promise.all([one, two]);
  expect(log).toEqual(["a", "b"]);
  await controller.dispose();
  await controller.dispose();
  expect(log).toEqual(["a", "b", "close:b", "close:a"]);
  const broken = new Controller({
    id: "r",
    agent: new Agent({
      id: "a",
      model: { providerId: "test", modelId: "test" },
    }),
    plugins: [
      plugin("c"),
      {
        id: "bad",
        setup() {
          throw Error("setup");
        },
      },
    ],
  });
  await expect(broken.initialize()).rejects.toThrow("setup");
  expect(log.at(-1)).toBe("close:c");
  await expect(broken.initialize()).rejects.toThrow();
  await broken.dispose();
});
it("rejects conflicting backends and backend attachment after initialization", async () => {
  const storage = (id: string): Plugin => ({
    id,
    setup(beavory) {
      beavory.storage.register(createMemoryBackend());
    },
  });
  const broken = new Controller({
    id: "r",
    agent: new Agent({
      id: "a",
      model: { providerId: "test", modelId: "test" },
    }),
    plugins: [storage("one"), storage("two")],
  });
  await expect(broken.initialize()).rejects.toMatchObject({
    code: "RegistrationConflict",
  });
  await broken.dispose();
  const ready = new Controller({
    id: "r",
    agent: new Agent({
      id: "a",
      model: { providerId: "test", modelId: "test" },
    }),
  });
  await ready.initialize();
  await expect(ready.plugins.attach(storage("late"))).rejects.toMatchObject({
    code: "InvalidTransition",
  });
  await ready.dispose();
});
it("rejects initialization once disposal has started, including before first initialize", async () => {
  const ready = new Controller({
    id: "r",
    agent: new Agent({
      id: "a",
      model: { providerId: "test", modelId: "test" },
    }),
  });
  await ready.initialize();
  const closing = ready.dispose();
  await expect(ready.initialize()).rejects.toMatchObject({ code: "Disposed" });
  await expect(ready.createSession()).rejects.toMatchObject({
    code: "Disposed",
  });
  await closing;
  await expect(ready.initialize()).rejects.toMatchObject({ code: "Disposed" });
  const unused = new Controller({
    id: "unused",
    agent: new Agent({
      id: "unused",
      model: { providerId: "test", modelId: "test" },
    }),
  });
  await unused.dispose();
  await expect(unused.initialize()).rejects.toMatchObject({ code: "Disposed" });
});
