import { expect, it } from "vitest";
import { createMemoryBackend } from "../../src/state/memory-backend.js";
import { ThreadService } from "../../src/state/threads.js";
import { StateQueries } from "../../src/state/queries.js";
import { ForkService } from "../../src/state/fork.js";
import { AssistantMessage, HumanMessage } from "../../src/messages/message.js";
import { MessageCodec } from "../../src/messages/codec.js";
import { definePluginState, PluginStateAccess } from "../../src/state/plugin-state.js";
import { z } from "zod";
it("copies a safe prefix with independent membership, scope and lineage", async () => {
  const backend = createMemoryBackend(),
    threads = new ThreadService(backend),
    queries = new StateQueries(backend),
    forks = new ForkService(backend);
  const source = await threads.create({
    scope: { userId: "u" },
    messages: [MessageCodec.encode(new HumanMessage("hello", { id: "m1" }))],
  });
  const fork = await forks.fork(source.id, {});
  expect(fork).toMatchObject({
    parentThreadId: source.id,
    sourceCheckpointId: source.currentCheckpointId,
    scope: { userId: "u" },
    activeStreamId: null,
  });
  await threads.delete(source.id);
  expect((await queries.getHistory(fork.id)).items[0]!.id).toBe("m1");
  expect(
    (await backend.checkpoints.get(fork.currentCheckpointId))!
      .parentCheckpointId,
  ).toBeNull();
  await backend.close();
});

it("resets forked state from an old checkpoint at the current schema version", async () => {
  const backend = createMemoryBackend();
  const source = await new ThreadService(backend).create({}, {
    pluginStates: [{
      pluginId: "test", namespace: "count", ownerType: "thread", ownerId: "source",
      version: 1, revision: 1, data: 5,
    }]
  });
  const definition = definePluginState({
    pluginId: "test", namespace: "count", version: 2, schema: z.number(),
    initial: 0, fork: "reset", migrate: () => 100,
  });
  const fork = await new ForkService(backend, [definition]).fork(source.id, {
    atCheckpointId: source.currentCheckpointId,
  });
  const checkpoint = (await backend.checkpoints.get(fork.currentCheckpointId))!;
  const access = new PluginStateAccess([definition], { type: "thread", id: fork.id }, checkpoint.state.pluginStates);
  expect(access.get(definition)).toBe(0);
});
it("rejects unsafe current checkpoints and conflicting or non-boundary selectors", async () => {
  const backend = createMemoryBackend(),
    threads = new ThreadService(backend),
    forks = new ForkService(backend);
  const source = await threads.create({
    messages: [
      MessageCodec.encode(
        new AssistantMessage([
          { type: "tool-call", toolCallId: "c", toolName: "write", arguments: {} },
        ]),
      ),
    ],
  });
  await expect(forks.fork(source.id, {})).rejects.toMatchObject({
    code: "UnsafeForkPoint",
  });
  await expect(
    forks.fork(source.id, {
      atCheckpointId: source.currentCheckpointId,
      atMessageId: "m",
    }),
  ).rejects.toThrow();
  await backend.close();
});
it("forks at the first checkpoint ending with a message without hydrating every checkpoint", async () => {
  const backend = createMemoryBackend(),
    threads = new ThreadService(backend),
    forks = new ForkService(backend);
  const message = (id: string) => MessageCodec.encode(new HumanMessage(id, { id }));
  const source = await threads.create({ messages: [message("m1")] });
  const append = (id: string) => threads.mutate(source.id, (cp) => ({
    ...cp, state: { ...cp.state, messages: [...cp.state.messages, message(id)] },
  }));
  await append("m2");
  const atM2 = (await backend.threads.get(source.id))!.currentCheckpointId;
  await threads.rename(source.id, "still ends with m2");
  await append("m3");
  backend.checkpoints.list = () => Promise.reject(new Error("fork must not load every checkpoint"));
  const fork = await forks.fork(source.id, { atMessageId: "m2" });
  expect(fork.sourceCheckpointId).toBe(atM2);
  expect((await backend.checkpoints.get(fork.currentCheckpointId))!.state.messages.map((m) => m.id)).toEqual(["m1", "m2"]);
  expect((await forks.fork(source.id, { atMessageId: "m1" })).sourceCheckpointId).toBe(source.currentCheckpointId);
  await expect(forks.fork(source.id, { atMessageId: "missing" })).rejects.toMatchObject({ code: "CheckpointNotFound" });
  await backend.close();
});

it("forks by message with a logarithmic number of history reads", async () => {
  const backend = createMemoryBackend(),
    threads = new ThreadService(backend),
    forks = new ForkService(backend);
  const message = (id: string) => MessageCodec.encode(new HumanMessage(id, { id }));
  const source = await threads.create({ messages: [message("m0")] });
  for (let i = 1; i < 256; i++)
    await threads.mutate(source.id, (cp) => ({ ...cp, state: { ...cp.state, messages: [...cp.state.messages, message("m" + i)] } }));
  const history = backend.checkpoints.history.bind(backend.checkpoints);
  let reads = 0;
  backend.checkpoints.history = (...args) => { reads++; return history(...args); };
  const fork = await forks.fork(source.id, { atMessageId: "m200" });
  expect((await backend.checkpoints.get(fork.currentCheckpointId))!.state.messages.at(-1)!.id).toBe("m200");
  expect(reads).toBeLessThan(20);
  await backend.close();
});

it("rejects a fork whose explicit id names an existing Thread with RegistrationConflict", async () => {
  const backend = createMemoryBackend(),
    threads = new ThreadService(backend);
  const source = await threads.create({});
  const existing = await threads.create({});
  await expect(new ForkService(backend).fork(source.id, { id: existing.id }))
    .rejects.toMatchObject({ code: "RegistrationConflict" });
  await backend.close();
});
