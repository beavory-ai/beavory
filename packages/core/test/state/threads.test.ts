import { expect, it } from "vitest";
import { BeavoryError, fail } from "../../src/errors.js";
import { createMemoryBackend } from "../../src/state/memory-backend.js";
import type { StorageBackend } from "../../src/state/storage-ports.js";
import { ThreadService } from "../../src/state/threads.js";
import { MessageCodec } from "../../src/messages/codec.js";
import { AssistantMessage, HumanMessage, ToolMessage, type MessageData } from "../../src/messages/message.js";
import { ForkService } from "../../src/state/fork.js";

/** The create pre-check misses the Thread (as if another create committed right after it), and commit can be replaced. */
function racedBackend(backend: StorageBackend, commit = backend.commits.commit): StorageBackend {
  let stale = true;
  return {
    ...backend,
    threads: {
      ...backend.threads,
      get: async (id, options) => {
        if (stale) { stale = false; return null; }
        return backend.threads.get(id, options);
      },
    },
    commits: { ...backend.commits, commit },
  };
}

it.each(["CommitConflict", "OwnershipLost"])("turns %s into RegistrationConflict when the Thread now exists", async (code) => {
  const backend = createMemoryBackend();
  await new ThreadService(backend).create({ id: "taken" });
  const commit = code === "CommitConflict" ? backend.commits.commit : async () => fail(code, "Lease lost");
  const error = await new ThreadService(racedBackend(backend, commit)).create({ id: "taken" }).catch((e: unknown) => e);
  expect(error).toMatchObject({ code: "RegistrationConflict", cause: { code } });
  await backend.close();
});

it("rethrows a commit error unchanged when no Thread has the id", async () => {
  const backend = createMemoryBackend();
  const original = new BeavoryError("CommitConflict", "Head changed");
  const error = await new ThreadService(racedBackend(backend, async () => { throw original; }))
    .create({ id: "fresh" }).catch((e: unknown) => e);
  expect(error).toBe(original);
  expect(await backend.threads.get("fresh")).toBeNull();
  await backend.close();
});

it("says the id is taken or being created when another owner holds the lease of an unused id", async () => {
  const backend = createMemoryBackend();
  await backend.ownership.acquire({ threadId: "ghost", ownerToken: "other", ttlMs: 60000 });
  const error = await new ThreadService(backend).create({ id: "ghost" }).catch((e: unknown) => e);
  expect(error).toMatchObject({ code: "RegistrationConflict", message: "Thread ID is taken or being created: ghost", cause: { code: "OwnerActive" } });
  expect(await backend.threads.get("ghost", { includeDeleted: true })).toBeNull();
  await backend.close();
});

const ask = MessageCodec.encode(new HumanMessage("ask", { id: "ask" }));
const call = MessageCodec.encode(new AssistantMessage([{ type: "tool-call", toolName: "work", toolCallId: "open", arguments: {} }]));
const unmatched = MessageCodec.encode(new ToolMessage("done", { toolCallId: "absent" }));

// A batch carries only the change, so these rules over the whole history are checked before it is built.
it.each([
  ["a message id the kept history already has", { messages: [MessageCodec.encode(new HumanMessage("again", { id: "ask" }))] }],
  ["a tool result without its call", { messages: [unmatched] }],
  ["an end that leaves a tool call open, with no new message", { messages: [], cause: "Terminal" as const }],
])("mutate rejects %s", async (_name, { messages, ...change }) => {
  const backend = createMemoryBackend(), threads = new ThreadService(backend);
  const { id } = await threads.create({ messages: [ask, call] });
  await expect(threads.mutate(id, (cp) => ({ ...cp, ...change, state: { ...cp.state, messages: [...cp.state.messages, ...messages] } })))
    .rejects.toMatchObject({ code: "InvalidMessage" });
  expect((await backend.threads.get(id))!.revision).toBe(1);
  await backend.close();
});

it("create rejects a tool result without its call", async () => {
  const backend = createMemoryBackend();
  await expect(new ThreadService(backend).create({ id: "refused", messages: [ask, unmatched] })).rejects.toMatchObject({ code: "InvalidMessage" });
  expect(await backend.threads.get("refused")).toBeNull();
  await backend.close();
});

it("says in every commit whether the whole history leaves a tool call open", async () => {
  const backend = createMemoryBackend(), threads = new ThreadService(backend);
  const open: boolean[] = [], commit = backend.commits.commit;
  backend.commits.commit = async (batch, lease) => {
    open.push(batch.messages.openToolCalls);
    return commit(batch, lease);
  };
  const ask = MessageCodec.encode(new HumanMessage("ask", { id: "ask" }));
  const calls = MessageCodec.encode(new AssistantMessage(["one", "two"].map((toolCallId) =>
    ({ type: "tool-call" as const, toolName: "lookup", toolCallId, arguments: {} }))));
  const [one, two] = ["one", "two"].map((toolCallId) => MessageCodec.encode(new ToolMessage("found", { toolCallId })));
  const thread = await threads.create({ messages: [ask, calls] });
  const change = (edit: (messages: readonly MessageData[]) => readonly MessageData[]) =>
    threads.mutate(thread.id, (cp) => ({ ...cp, state: { ...cp.state, messages: edit(cp.state.messages) } }));
  await threads.rename(thread.id, "still open");
  await change((messages) => [...messages, one!]);
  await change((messages) => [...messages, two!]);
  await threads.rename(thread.id, "answered");
  await change((messages) => messages.slice(0, 3));
  await change((messages) => messages.slice(0, 1));
  await new ForkService(backend).fork(thread.id);
  expect(open).toEqual([true, true, true, false, false, true, false, false]);
});
