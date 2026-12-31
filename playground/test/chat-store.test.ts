import { afterEach, expect, it, vi } from "vitest";
import { z } from "zod";
import { Agent, Controller, createTool } from "@beavory/core";
import { MockModel, type MockModelScript } from "@beavory/core/testing";
import { BeavoryClient } from "@beavory/client";
import { Beavory } from "@beavory/server";
import { ChatStore, userMessage, type Chat, type ChatView } from "../src/lib/chat-store";

const cleanup: (() => unknown)[] = [];
afterEach(async () => { for (const step of cleanup.splice(0).reverse()) await step(); });

/** Runs a server; `drop()` breaks every open response, as a lost network does. */
async function start(scripts: readonly MockModelScript[], { sessions = true } = {}) {
  let ran = 0;
  const refund = createTool({
    name: "refund", description: "Refund an order", inputSchema: z.object({ order: z.string() }),
    payloadSchema: z.object({ question: z.string() }), responseSchema: z.object({ approved: z.boolean() }),
    execute: (_input, context) => context.suspend({ question: "Refund?" }),
    resume: answer => { ran++; return answer.approved ? "refunded" : "rejected"; },
  });
  const model = new MockModel(scripts);
  const agent = new Agent({ id: "support", model, tools: { refund } });
  const beavory = new Beavory(sessions ? { controllers: [new Controller({ id: "main", agent })] } : { agents: [agent] });
  let host = await beavory.listen(0);
  cleanup.push(() => host.shutdown());
  /** The same address without its data, which was in memory. */
  const replace = async () => {
    await host.shutdown();
    const empty = new Agent({ id: "support", model: new MockModel([]) });
    host = await new Beavory({ controllers: [new Controller({ id: "main", agent: empty })] }).listen(Number(new URL(host.url).port));
  };
  const open = new Set<AbortController>();
  const client = new BeavoryClient({
    baseURL: host.url,
    fetch: async (input, init) => {
      const lost = new AbortController();
      open.add(lost);
      return fetch(input, { ...init, signal: init?.signal ? AbortSignal.any([init.signal, lost.signal]) : lost.signal });
    },
  });
  const [info] = await client.listAgents();
  /** What one browser tab keeps over a reload. */
  const tab = () => { const kept = new Map<string, string>(); return { getItem: (key: string) => kept.get(key) ?? null, setItem: (key: string, value: string) => { kept.set(key, value); } }; };
  const newStore = (memory = tab()) => { const store = new ChatStore(client, memory); cleanup.push(() => store.dispose()); return store; };
  return { client, model, replace, tab, info: info!, store: newStore(), newStore, ran: () => ran, drop: () => { for (const lost of open) lost.abort(); open.clear(); } };
}
const until = (chat: Chat, check: (view: ChatView) => void) => vi.waitFor(() => check(chat.get()), { timeout: 5000 });
const texts = (view: ChatView) => (view.state?.messages ?? []).map(({ role, content }) =>
  role + ": " + content.map(part => part.type === "text" ? part.text : part.type).join(""));
const say = (text: string) => userMessage(text, []);
const refundCall: MockModelScript = { toolCalls: [{ name: "refund", input: { order: "42" } }] };

it("streams an answer and keeps it after the run ends", async () => {
  const { store, info } = await start([{ text: ["Hel", "lo"] }]);
  const chat = store.open(info, null);
  const seen = new Set<string>();
  chat.subscribe(() => { const last = chat.get().state?.currentMessage?.content[0]; if (last?.type === "text") seen.add(last.text); });
  await chat.send(say("Hi"));
  await until(chat, view => expect(view).toMatchObject({ connection: "live", error: null, state: { status: "completed" } }));
  expect(texts(chat.get())).toEqual(["user: Hi", "assistant: Hello"]);
  expect(chat.get().threadId).toBe(chat.get().state!.threadId);
  expect(seen.size).toBeGreaterThan(0);
  expect(store.open(info, chat.get().threadId)).toBe(chat);
  expect((await chat.session!.thread.list()).items).toMatchObject([{ metadata: { title: "Hi" } }]);
});

it("opens a stored chat with its messages and pending approval", async () => {
  const { store, newStore, info } = await start([refundCall]);
  const chat = store.open(info, null);
  await chat.send(say("Refund 42"));
  await until(chat, view => expect(view.state?.status).toBe("suspended"));
  const again = newStore().open(info, chat.get().threadId);
  await until(again, view => expect(view.state).toMatchObject({ status: "suspended", interrupt: { payload: { question: "Refund?" } } }));
  expect(texts(again.get())).toEqual(["user: Refund 42", "assistant: tool-call"]);
});

it("runs two chats at once without mixing them", async () => {
  const gate = Promise.withResolvers<void>();
  const { store, model, info } = await start([{ text: "First", gate: gate.promise }, { text: "Second" }]);
  const first = store.open(info, null), second = store.open(info, null);
  await first.send(say("1"));
  await vi.waitFor(() => expect(model.calls).toHaveLength(1));
  await second.send(say("2"));
  await until(second, view => expect(texts(view)).toEqual(["user: 2", "assistant: Second"]));
  expect(first.get().state?.status).toBe("running");
  gate.resolve();
  await until(first, view => expect(texts(view)).toEqual(["user: 1", "assistant: First"]));
});

it("queues a message sent while the agent is running", async () => {
  const gate = Promise.withResolvers<void>();
  const { store, info } = await start([{ text: "One", gate: gate.promise }, { text: "Two" }]);
  const chat = store.open(info, null);
  await chat.send(say("a"));
  await chat.send(say("b"));
  await until(chat, view => expect(view.state?.queuedInputs).toBe(1));
  gate.resolve();
  await until(chat, view => expect(texts(view)).toEqual(["user: a", "assistant: One", "user: b", "assistant: Two"]));
});

const queued = (view: ChatView) => view.queue.map(({ content, joining }) => [content[0]?.type === "text" && content[0].text, joining]);

it("shows the waiting messages, and takes one back without touching the others or the run", async () => {
  const gate = Promise.withResolvers<void>();
  const { store, info } = await start([{ text: "One", gate: gate.promise }, { text: "Two" }]);
  const chat = store.open(info, null);
  for (const text of ["a", "b", "c"]) await chat.send(say(text));
  await until(chat, view => expect(queued(view)).toEqual([["b", false], ["c", false]]));
  chat.unqueue(chat.get().queue[0]!.id);
  expect(queued(chat.get())).toEqual([["c", false]]);
  await until(chat, view => expect(view.state?.queuedInputs).toBe(1));
  gate.resolve();
  await until(chat, view => expect(texts(view)).toEqual(["user: a", "assistant: One", "user: c", "assistant: Two"]));
  expect(chat.get().queue).toEqual([]);
});

it("sends a waiting message into the running answer, before those that wait", async () => {
  const gate = Promise.withResolvers<void>();
  const { store, info, model } = await start([{ text: "One", gate: gate.promise }, { text: "Two" }, { text: "Three" }]);
  const chat = store.open(info, null);
  for (const text of ["a", "b", "c"]) await chat.send(say(text));
  await until(chat, view => expect(queued(view)).toHaveLength(2));
  await chat.sendNow(chat.get().queue[1]!.id);
  expect(queued(chat.get())).toEqual([["c", true], ["b", false]]);
  expect(model.calls).toHaveLength(1);
  gate.resolve();
  await until(chat, view => expect(texts(view)).toEqual(["user: a", "assistant: One", "user: c", "assistant: Two", "user: b", "assistant: Three"]));
  expect(chat.get().queue).toEqual([]);
});

it("stop cancels the run", async () => {
  const { store, info } = await start([{ text: "never", gate: new Promise(() => { }) }]);
  const chat = store.open(info, null);
  await chat.send(say("a"));
  await until(chat, view => expect(view.state?.status).toBe("running"));
  await chat.stop();
  await until(chat, view => expect(view.state?.status).toBe("cancelled"));
});

it("runs an approved tool once, and tells a second page that it was answered", async () => {
  const { store, newStore, info, ran } = await start([refundCall, { text: "Done" }]);
  const chat = store.open(info, null);
  await chat.send(say("Refund 42"));
  await until(chat, view => expect(view.state?.status).toBe("suspended"));
  const other = newStore().open(info, chat.get().threadId);
  await until(other, view => expect(view.state?.interrupt).toBeTruthy());
  const interrupt = other.get().state!.interrupt!;
  await chat.answer(interrupt, { approved: true });
  await until(other, view => expect(view.state?.status).toBe("completed"));
  await expect(other.answer(interrupt, { approved: true })).rejects.toMatchObject({ remote: { code: "AlreadyResumed" } });
  expect(ran()).toBe(1);
});

it("reconnects after the stream drops and shows what it missed", async () => {
  const gate = Promise.withResolvers<void>();
  const { store, info, drop } = await start([{ text: "Late", gate: gate.promise }]);
  const chat = store.open(info, null);
  await chat.send(say("a"));
  await until(chat, view => expect(view.state?.status).toBe("running"));
  drop();
  await until(chat, view => expect(view.connection).toBe("reconnecting"));
  gate.resolve();
  await until(chat, view => expect(view.connection).toBe("live"));
  await until(chat, view => expect(texts(view)).toEqual(["user: a", "assistant: Late"]));
});

it("says that a chat is gone instead of trying forever", async () => {
  const { store, info } = await start([]);
  const chat = store.open(info, "missing");
  await until(chat, view => expect(view).toMatchObject({ connection: "closed", error: { code: "ThreadNotFound" } }));
});

it("creates no thread before the first message", async () => {
  const { store, info, client } = await start([]);
  store.open(info, null);
  const session = await client.getAgent(info.id).sessions.create();
  expect((await session.thread.list()).items).toEqual([]);
});

it("keeps few streams open, because a browser limits them, and leaves the runs alone", async () => {
  const { store, info } = await start([{ text: "1" }, { text: "2" }, { text: "3" }, { text: "4" }]);
  const chats: Chat[] = [];
  for (const text of ["a", "b", "c", "d"]) {
    const chat = store.open(info, null);
    chats.push(chat);
    await chat.send(say(text));
    await until(chat, view => expect(view.state?.status).toBe("completed"));
  }
  expect(chats.map(chat => chat.get().connection)).toEqual(["closed", "live", "live", "live"]);
  const again = store.open(info, chats[0]!.get().threadId);
  expect(again).not.toBe(chats[0]);
  await until(again, view => expect(texts(view)).toEqual(["user: a", "assistant: 1"]));
});

it("chats with an agent without Sessions and sends earlier messages", async () => {
  const { store, info, model, ran } = await start([{ text: "One" }, refundCall, { text: "Refunded" }, { text: "Bye" }], { sessions: false });
  const chat = store.open(info, null);
  await chat.send(say("a"));
  await until(chat, view => expect(texts(view)).toEqual(["user: a", "assistant: One"]));
  await chat.send(say("refund"));
  await until(chat, view => expect(view.state?.status).toBe("suspended"));
  await expect(chat.send(say("b"))).rejects.toThrow("answer");
  await chat.answer(chat.get().state!.interrupt!, { approved: true });
  await until(chat, view => expect(view.state?.status).toBe("completed"));
  expect(ran()).toBe(1);
  await chat.send(say("bye"));
  await until(chat, view => expect(texts(view).at(-1)).toBe("assistant: Bye"));
  expect(texts(chat.get())).toHaveLength(8);
  expect(model.calls.at(-1)!.messages.length).toBeGreaterThanOrEqual(7);
  expect(chat.session).toBeNull();
});

it("continues without Sessions after a stopped answer", async () => {
  const { store, info } = await start([{ text: "never", gate: new Promise(() => { }) }, { text: "Two" }], { sessions: false });
  const chat = store.open(info, null);
  await chat.send(say("a"));
  await until(chat, view => expect(view.state?.status).toBe("running"));
  await chat.stop();
  await until(chat, view => expect(view.state?.status).toBe("cancelled"));
  await chat.send(say("b"));
  await until(chat, view => expect(texts(view)).toEqual(["user: a", "user: b", "assistant: Two"]));
});

it("makes a user message with files, images apart", () => {
  expect(userMessage("Look", [{ mediaType: "image/png", data: "AA==" }, { mediaType: "application/pdf", data: "BB==" }])).toEqual({
    schemaVersion: 1, id: expect.any(String), role: "user",
    content: [{ type: "text", text: "Look" }, { type: "image", mediaType: "image/png", data: "AA==" }, { type: "file", mediaType: "application/pdf", data: "BB==" }],
  });
});

it("lists every chat, the latest used first, and not a removed one", async () => {
  const { store, info } = await start([{ text: "1" }, { text: "2" }, { text: "3" }, { text: "4" }]);
  const chats: Chat[] = [];
  for (const text of ["a", "b", "c", "again"]) {
    const chat = text === "again" ? chats[0]! : store.open(info, null);
    chats.push(chat);
    await chat.send(say(text));
    await until(chat, view => { expect(view.state?.status).toBe("completed"); expect(texts(view)).toContain("user: " + text); });
  }
  const titles = async (pageSize?: number) => (await store.list(info, pageSize)).map(item => item.metadata.title);
  expect(await titles()).toEqual(["a", "c", "b"]);
  expect(await titles(2)).toEqual(["a", "c", "b"]);
  const items = await store.list(info);
  await store.remove(info, items[1]!.id);
  await store.rename(info, items[2]!.id, "renamed");
  expect((await titles()).toSorted()).toEqual(["a", "renamed"]);
  expect(await store.models(info)).toHaveLength(1);
});

it("editing keeps the original and drops later messages in the copy", async () => {
  const { store, info } = await start([{ text: "1" }, { text: "2" }, { text: "new 2" }]);
  const chat = store.open(info, null);
  for (const text of ["a", "b"]) {
    await chat.send(say(text));
    await until(chat, view => { expect(view.state?.status).toBe("completed"); expect(texts(view)).toContain("user: " + text); });
  }
  const copy = await store.editAndSend(info, chat, chat.get().state!.messages[2]!.id, say("B"));
  await until(copy, view => expect(texts(view)).toEqual(["user: a", "assistant: 1", "user: B", "assistant: new 2"]));
  expect(copy.get().threadId).not.toBe(chat.get().threadId);
  expect(texts(chat.get())).toEqual(["user: a", "assistant: 1", "user: b", "assistant: 2"]);
});

it("editing the first message starts a new chat", async () => {
  const { store, info } = await start([{ text: "1" }, { text: "2" }]);
  const chat = store.open(info, null);
  await chat.send(say("a"));
  await until(chat, view => expect(view.state?.status).toBe("completed"));
  const copy = await store.editAndSend(info, chat, chat.get().state!.messages[0]!.id, say("A"));
  await until(copy, view => expect(texts(view)).toEqual(["user: A", "assistant: 2"]));
});

it("lists again after the server forgot the page's own Session", async () => {
  const { store, info, client, replace } = await start([]);
  await store.list(info);
  await replace();
  // `fetch` may still hold a connection of the first server.
  await vi.waitFor(() => store.list(info));
  const { items } = await client.getAgent(info.id).sessions.list();
  expect(items).toMatchObject([{ metadata: { createdBy: "playground" } }]);
  await store.models(info);
  expect((await client.getAgent(info.id).sessions.list()).items).toHaveLength(1);
});

it("refuses a message while another page's run answers, instead of losing it", async () => {
  const gate = Promise.withResolvers<void>();
  const { store, newStore, info } = await start([{ text: "One", gate: gate.promise }, { text: "Two" }]);
  const chat = store.open(info, null);
  await chat.send(say("a"));
  await until(chat, view => expect(view.state?.status).toBe("running"));
  const other = newStore().open(info, chat.get().threadId);
  await expect(other.send(say("b"))).rejects.toThrow("another window");
  gate.resolve();
  await until(other, view => expect(view.state?.status).toBe("completed"));
  await other.send(say("b"));
  await until(chat, view => expect(texts(view)).toEqual(["user: a", "assistant: One", "user: b", "assistant: Two"]));
});

it("a reload continues in the same Session, so its queue and new messages still run", async () => {
  const gate = Promise.withResolvers<void>();
  const { newStore, tab, client, info } = await start([{ text: "One", gate: gate.promise }, { text: "Two" }, { text: "Three" }]);
  const memory = tab(), before = newStore(memory).open(info, null);
  await before.send(say("a"));
  await before.send(say("b"));
  const store = newStore(memory), after = store.open(info, before.get().threadId);
  await until(after, view => expect(view.state?.queuedInputs).toBe(1));
  await after.send(say("c"));
  gate.resolve();
  await until(after, view => expect(texts(view)).toEqual(["user: a", "assistant: One", "user: b", "assistant: Two", "user: c", "assistant: Three"]));
  await store.list(info);
  await newStore(memory).list(info);
  expect((await client.getAgent(info.id).sessions.list()).items).toHaveLength(2);
});

it("follows nothing while the page is hidden, and shows what it missed", async () => {
  const gate = Promise.withResolvers<void>();
  const { store, info } = await start([{ text: "Late", gate: gate.promise }]);
  const chat = store.open(info, null);
  await chat.send(say("a"));
  await until(chat, view => expect(view.state?.status).toBe("running"));
  store.setActive(false);
  gate.resolve();
  await new Promise(resolve => setTimeout(resolve, 300));
  expect(chat.get().state?.status).toBe("running");
  store.setActive(true);
  await until(chat, view => expect(texts(view)).toEqual(["user: a", "assistant: Late"]));
});

it("tries again at once when the server is back", async () => {
  const { store, info, drop } = await start([{ text: "1" }]);
  const chat = store.open(info, null);
  await chat.send(say("a"));
  await until(chat, view => expect(view.state?.status).toBe("completed"));
  drop();
  await until(chat, view => expect(view.connection).toBe("reconnecting"));
  store.setActive(false);
  store.setActive(true);
  await vi.waitFor(() => expect(chat.get().connection).toBe("live"), { timeout: 700 });
});

it("keeps the chat of an agent without Sessions until a new one is asked for", async () => {
  const { store, info } = await start([{ text: "One" }], { sessions: false });
  const chat = store.open(info, null);
  await chat.send(say("a"));
  await until(chat, view => expect(view.state?.status).toBe("completed"));
  expect(store.open(info, null)).toBe(chat);
  expect(store.open(info, null, true)).not.toBe(chat);
  expect(chat.get().connection).toBe("closed");
});

it("says that a chat without Sessions is too large for one request", async () => {
  const { store, model, info } = await start([{ text: "One" }], { sessions: false });
  await expect(store.open(info, null).send(say("x".repeat(16 * 1024 * 1024)))).rejects.toThrow("new chat");
  expect(model.calls).toHaveLength(0);
});

it("does not start another chat when the edited message is gone", async () => {
  const { store, info } = await start([{ text: "1" }]);
  const chat = store.open(info, null);
  await chat.send(say("a"));
  await until(chat, view => expect(view.state?.status).toBe("completed"));
  await expect(store.editAndSend(info, chat, "missing", say("b"))).rejects.toThrow("not in this chat");
  expect(await store.list(info)).toHaveLength(1);
});

it("sends when the run has ended but the page has not heard of it yet", async () => {
  const gate = Promise.withResolvers<void>();
  const { store, info } = await start([{ text: "One", gate: gate.promise }, { text: "Two" }]);
  const chat = store.open(info, null);
  await chat.send(say("a"));
  await until(chat, view => expect(view.state?.status).toBe("running"));
  store.setActive(false);
  gate.resolve();
  await vi.waitFor(async () => expect((await chat.session!.info()).idle).toBe(true));
  expect(chat.get().state?.status).toBe("running");
  await chat.send(say("b"));
  store.setActive(true);
  await until(chat, view => expect(texts(view)).toEqual(["user: a", "assistant: One", "user: b", "assistant: Two"]));
});

it("sends a message with the chosen effort, in the options of the provider", async () => {
  const { store, info, model } = await start([{ text: "one" }, { text: "two" }]);
  await expect(store.effortOptions(info, null, "high")).rejects.toMatchObject({ remote: { code: "UnsupportedOption" } });
  Object.assign(model, { effortOptions: (level: string, options: object) => ({ ...options, reasoning_effort: level }) });
  expect(await store.effortOptions(info, null, "low")).toEqual({ reasoning_effort: "low" });
  const [listed] = await store.models(info);
  const modelOptions = await store.effortOptions(info, listed!.profile, "high");
  const chat = store.open(info, null);
  await chat.send(say("Hi"), { modelOptions });
  await until(chat, view => expect(view.state?.status).toBe("completed"));
  await chat.send(say("Again"));
  await until(chat, view => expect(texts(view)).toHaveLength(4));
  expect(model.calls.map(call => call.options)).toEqual([{ reasoning_effort: "high" }, undefined]);
});

it("restores a checkpoint in a copy that ends there, and keeps the chat", async () => {
  const { store, info } = await start([{ text: "1" }, { text: "2" }, { text: "new 2" }]);
  const chat = store.open(info, null);
  for (const text of ["a", "b"]) {
    await chat.send(say(text));
    await until(chat, view => { expect(view.state?.status).toBe("completed"); expect(texts(view)).toContain("user: " + text); });
  }
  const copy = await store.restore(info, chat, chat.get().state!.messages[1]!.id);
  await until(copy, view => expect(texts(view)).toEqual(["user: a", "assistant: 1"]));
  await copy.send(say("c"));
  await until(copy, view => expect(texts(view)).toEqual(["user: a", "assistant: 1", "user: c", "assistant: new 2"]));
  expect(texts(chat.get())).toEqual(["user: a", "assistant: 1", "user: b", "assistant: 2"]);
});

it("continues a run that failed from its last step", async () => {
  const { store, info, model } = await start([{ error: new Error("provider down") }, { text: "Hello" }]);
  const chat = store.open(info, null);
  await chat.send(say("a"));
  await until(chat, view => expect(view.state?.status).toBe("failed"));
  await chat.recover();
  await until(chat, view => expect(view.state?.status).toBe("completed"));
  expect(texts(chat.get())).toEqual(["user: a", "assistant: Hello"]);
  expect(model.calls).toHaveLength(2);
});

it("marks a run that nobody here drives, and does not take it from its live owner", async () => {
  const gate = Promise.withResolvers<void>();
  const { store, newStore, info, model } = await start([{ text: "One", gate: gate.promise }]);
  const chat = store.open(info, null);
  await chat.send(say("a"));
  await until(chat, view => expect(view.state?.status).toBe("running"));
  const other = newStore().open(info, chat.get().threadId);
  await until(other, view => expect(view.detached).toBe(true));
  expect(chat.get().detached).toBe(false);
  const seen: (string | undefined)[] = [];
  other.subscribe(() => seen.push(other.get().state?.status));
  await expect(other.recover()).rejects.toThrow("still has an owner");
  await vi.waitFor(() => expect(seen).toContain("failed"));
  await until(other, view => expect(view).toMatchObject({ detached: true, state: { status: "running", error: null } }));
  gate.resolve();
  await until(other, view => expect(view).toMatchObject({ detached: false, state: { status: "completed" } }));
  expect(model.calls).toHaveLength(1);
});

it("answers a run of another chat without touching the Session it is open in, and only once", async () => {
  const { store, newStore, client, info, ran } = await start([refundCall, { text: "Done" }, { text: "Still here" }]);
  const chat = store.open(info, null);
  await chat.send(say("Refund 42"));
  await until(chat, view => expect(view.state?.status).toBe("suspended"));
  const [run] = (await client.getAgent("support").listStreams({ status: "suspended" })).items, session = chat.session!;
  const interrupt = chat.get().state!.interrupt!, approver = newStore();
  expect(run).toMatchObject({ threadId: chat.get().threadId, owned: false });
  await approver.answer(info, run!.scope, interrupt, { approved: true });
  await until(chat, view => expect(view.state?.status).toBe("completed"));
  await expect(newStore().answer(info, run!.scope, interrupt, { approved: true })).rejects.toMatchObject({ remote: { code: "AlreadyResumed" } });
  expect(ran()).toBe(1);
  expect(await session.info()).toMatchObject({ selectedThreadId: chat.get().threadId });
  await chat.send(say("And now?"));
  await until(chat, view => expect(texts(view).at(-1)).toBe("assistant: Still here"));
});
it("acts on a run with the scope of that run, which its tools see", async () => {
  const { store, client, info } = await start([refundCall, { text: "Done" }]);
  const sessions = client.getAgent("support").sessions, own = await sessions.create({ scope: { userId: "an" } });
  await own.thread.create({});
  await own.followUp(say("Refund 42"));
  await vi.waitFor(async () => expect((await own.state.get()).interrupt).not.toBeNull(), { timeout: 5000 });
  const [run] = (await client.getAgent("support").listStreams()).items;
  await store.answer(info, run!.scope, (await own.state.get()).interrupt!, { approved: true });
  expect((await sessions.list({ scope: { userId: "an" } })).items).toHaveLength(2);
  expect((await sessions.list()).items.every(({ scope }) => scope.userId === "an")).toBe(true);
});
