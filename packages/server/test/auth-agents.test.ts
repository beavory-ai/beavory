import { afterEach, expect, test, vi } from "vitest";
import { Agent, Controller, AssistantMessage, MessageCodec, createTool, stream } from "@beavory/core";
import { MockModel } from "@beavory/core/testing";
import { BeavoryClient } from "@beavory/client";
import { z } from "zod";
import { start, startServer } from "./helpers.js";
import type { Beavory } from "../src/index.js";
const startSelfHost = (beavory: Beavory) => beavory.listen(0);

let host: Awaited<ReturnType<typeof start>> | undefined;
afterEach(async () => { await host?.server.shutdown(); host = undefined; });
const auth = {
  provider: { async authenticate(request: Request) { const id = request.headers.get("x-user"); return id ? { id } : null; } },
  scope: (user: { id: string }) => ({ userId: user.id }),
};
function post(user: string, path: string, body: unknown) {
  return fetch(host!.url + path, { method: "POST", headers: { "x-user": user, "content-type": "application/json" }, body: JSON.stringify(body) });
}
function last(text: string) { return text.split("\n").filter(line => line.startsWith("data: ")).map(line => JSON.parse(line.slice(6))).at(-1)!; }

test("independent Agent controls cannot cross scope, including a supplied stream ID", async () => {
  const model = new MockModel([{ gate: new Promise<void>(() => { }), text: "later" }]);
  const agent = new Agent({ id: crypto.randomUUID(), model });
  host = await start({ agents: [agent], server: { auth } });
  const path = `/api/agents/${agent.id}`;
  const streaming = await post("alice", path + "/stream", { input: "work", options: { id: "known-stream" } });
  await expect.poll(() => model.calls.length).toBe(1);
  expect((await post("bob", path + "/signals", { streamId: "known-stream", content: "injected" })).status).toBe(404);
  expect((await post("bob", path + "/streams/known-stream/abort", {})).status).toBe(404);
  expect((await post("alice", path + "/signals", { streamId: "known-stream", content: "own" })).status).toBe(204);
  expect((await post("alice", path + "/streams/known-stream/abort", {})).status).toBe(204);
  await streaming.body?.cancel();
  expect((await post("alice", path + "/generate", { input: "forged", options: { scope: { userId: "bob" } } })).status).toBe(403);
});

test("suspended independent Agent retains owner scope across resume", async () => {
  const ask = createTool({ payloadSchema: z.json(), name: "ask", description: "Choose", inputSchema: z.object({}), responseSchema: z.string(), execute: (_, context) => context.suspend({ question: "Choose" }) });
  const model = new MockModel([{ response: { message: MessageCodec.encode(new AssistantMessage([{ type: "tool-call", toolName: "ask", toolCallId: "call", arguments: {} }])) } }, { text: "resumed" }]);
  const agent = new Agent({ id: crypto.randomUUID(), model, tools: { ask } });
  host = await start({ agents: [agent], server: { auth } });
  const path = `/api/agents/${agent.id}`;
  const event = last(await (await post("alice", path + "/stream", { input: "choose" })).text());
  expect(event.scope).toEqual({ userId: "alice" });
  const continuation = { resume: { interrupt: { id: event.payload.state.interrupt.id, threadId: event.threadId }, value: "yes" } };
  expect((await post("bob", path + "/stream", continuation)).status).toBe(404);
  expect(model.calls).toHaveLength(1);
  const resumed = await post("alice", path + "/stream", continuation);
  expect(resumed.status).toBe(200);
  expect(last(await resumed.text()).payload.state.status).toBe("completed");
});

test.each([
  ["stream", false], ["generate", false], ["stream", true], ["generate", true],
] as const)("aborts a waiting Agent after %s has ended (Controller: %s)", async (method, controlled) => {
  const ask = createTool({ payloadSchema: z.json(), name: "ask", description: "Choose", inputSchema: z.object({}), responseSchema: z.string(), execute: (_, context) => context.suspend({ question: "Choose" }) });
  const model = new MockModel([{ response: { message: MessageCodec.encode(new AssistantMessage([{ type: "tool-call", toolName: "ask", toolCallId: "call", arguments: {} }])) } }]);
  const agent = new Agent({ id: crypto.randomUUID(), model, tools: { ask } });
  host = await start(controlled
    ? { controllers: [new Controller({ id: crypto.randomUUID(), agent })], server: { auth } }
    : { agents: [agent], server: { auth } });
  const path = `/api/agents/${agent.id}`;
  const started = await post("alice", path + "/" + method, { input: "choose" });
  expect(started.status).toBe(200);
  const result = method === "stream"
    ? last(await started.text())
    : await started.json();
  const state = result.payload?.state ?? result;
  expect(state.status).toBe("suspended");
  const abort = path + "/streams/" + result.streamId + "/abort";
  expect((await post("alice", abort, {})).status).toBe(204);
  // A Controller stores the ended execution, so its abort is a conflict; a standalone Agent keeps nothing once it ends.
  expect((await post("alice", abort, {})).status).toBe(controlled ? 409 : 404);
  if (controlled) {
    expect(model.calls).toHaveLength(1);
    const response = await post("alice", path + "/stream", {
      resume: { interrupt: { id: state.interrupt.id, threadId: result.threadId }, value: "yes" },
    });
    expect(response.ok).toBe(false);
  }
});

test("persisted Agent continuation checks scope before SSE without a selected Session", async () => {
  const ask = createTool({ payloadSchema: z.json(), name: "ask", description: "Choose", inputSchema: z.object({}), responseSchema: z.string(), execute: (_, context) => context.suspend({ question: "Choose" }) });
  const model = new MockModel([{ response: { message: MessageCodec.encode(new AssistantMessage([{ type: "tool-call", toolName: "ask", toolCallId: "persisted-call", arguments: {} }])) } }, { text: "resumed" }]);
  const agent = new Agent({ id: crypto.randomUUID(), model, tools: { ask } });
  const controller = new Controller({ id: crypto.randomUUID(), agent });
  await controller.initialize();
  const result = await agent.generate("choose", { scope: { userId: "alice" } });
  host = await start({ controllers: [controller], server: { auth } });
  const restore = vi.spyOn(controller, "getSession");
  const path = `/api/agents/${agent.id}`;
  const continuation = { resume: { interrupt: { id: result.interrupt!.id, threadId: result.threadId }, value: "yes" } };
  expect((await post("bob", path + "/stream", continuation)).status).toBe(404);
  expect(model.calls).toHaveLength(1);
  const response = await post("alice", path + "/stream", continuation);
  expect(response.status).toBe(200);
  expect(last(await response.text()).payload.state.status).toBe("completed");
  expect(restore).not.toHaveBeenCalled();
});

test("idle Thread signals use core scope checks without restoring a Session", async () => {
  const model = new MockModel([{ text: "allowed" }]);
  const agent = new Agent({ id: crypto.randomUUID(), model });
  const controller = new Controller({ id: crypto.randomUUID(), agent });
  await controller.initialize();
  const session = await controller.createSession({ scope: { userId: "alice" } });
  const thread = await session.thread.create();
  host = await start({ controllers: [controller], server: { auth } });
  const restore = vi.spyOn(controller, "getSession");
  const path = `/api/agents/${agent.id}/signals`;
  expect((await post("bob", path, { threadId: thread.id, content: "foreign" })).status).toBe(404);
  expect(model.calls).toHaveLength(0);
  expect((await post("alice", path, { threadId: thread.id, content: "own" })).status).toBe(204);
  await expect.poll(() => model.calls.length).toBe(1);
  expect(restore).not.toHaveBeenCalled();
});

test("leaves Session-owned work to the Session abort route", async () => {
  const gate = Promise.withResolvers<void>();
  const model = new MockModel([{ gate: gate.promise, text: "finished" }]);
  const agent = new Agent({ id: crypto.randomUUID(), model });
  const controller = new Controller({ id: crypto.randomUUID(), agent });
  await controller.initialize();
  const session = await controller.createSession({ scope: { userId: "alice" } });
  const thread = await session.thread.create();
  host = await start({ controllers: [controller], server: { auth } });
  try {
    await session.followUp("work");
    await expect.poll(() => model.calls.length).toBe(1);
    const { activeStreamId: streamId } = await thread.snapshot();
    expect(streamId).toBeTruthy();
    const response = await post("alice", `/api/agents/${agent.id}/streams/${streamId}/abort`, {});
    expect(response.status).toBe(404);
    await session.abort();
    expect(session.state.get().status).toBe("cancelled");
  } finally { gate.resolve(); }
});

test("lets a suspended hook request abort without waiting for itself", async () => {
  const ask = createTool({ payloadSchema: z.json(), name: "ask", description: "Choose", inputSchema: z.object({}), responseSchema: z.string(), execute: (_, context) => context.suspend({ question: "Choose" }) });
  const model = new MockModel([{ response: { message: MessageCodec.encode(new AssistantMessage([{ type: "tool-call", toolName: "ask", toolCallId: "call", arguments: {} }])) } }]);
  const agent = new Agent({ id: crypto.randomUUID(), model, tools: { ask } });
  const controller = new Controller({
    id: crypto.randomUUID(), agent, plugins: [{
      id: "cancel-on-suspend",
      setup(context) {
        context.hook(stream.suspended, async event => {
          await agent.abort(event.streamId!);
        });
      },
    }]
  });
  host = await start({ controllers: [controller], server: { auth } });
  const result = await agent.generate("choose");
  const session = await controller.createSession();
  const thread = (await session.thread.get(result.threadId))!;
  await expect.poll(async () => (await thread.getStream(result.streamId))?.status).toBe("cancelled");
});

test.each([["adapter", startServer], ["self-host", startSelfHost]] as const)("%s Session viewers see a waiting Agent's committed cancellation", async (_, boot) => {
  const ask = createTool({ payloadSchema: z.json(), name: "ask", description: "Choose", inputSchema: z.object({}), responseSchema: z.string(), execute: (_, context) => context.suspend({ question: "Choose" }) });
  const model = new MockModel([{ response: { message: MessageCodec.encode(new AssistantMessage([{ type: "tool-call", toolName: "ask", toolCallId: "call", arguments: {} }])) } }]);
  const agent = new Agent({ id: crypto.randomUUID(), model, tools: { ask } });
  const controller = new Controller({ id: crypto.randomUUID(), agent });
  host = await start({ controllers: [controller], server: { auth } }, boot);
  const client = new BeavoryClient({ baseURL: host.url, headers: { "x-user": "alice" } });
  const remoteAgent = client.getAgent(agent.id);
  const result = await remoteAgent.generate("choose");
  expect(result.status).toBe("suspended");
  const session = await remoteAgent.sessions.create();
  await session.thread.switch(result.threadId);
  const events = await session.state.stream({ signal: AbortSignal.timeout(3000) });
  const iterator = events[Symbol.asyncIterator]();
  try {
    expect((await iterator.next()).value?.payload.state.status).toBe("suspended");
    await remoteAgent.abort(result.streamId);
    const terminal = await session.state.get();
    expect(terminal).toMatchObject({ status: "cancelled", interrupt: null });
    expect(terminal.messages.some(message => message.role === "user")).toBe(true);
    expect(terminal.messages.some(message => message.role === "tool")).toBe(true);
    let next = await iterator.next();
    while (!next.done && next.value.payload.state.status !== "cancelled") next = await iterator.next();
    expect(next.value?.payload.state.interrupt).toBe(null);
  } finally { await iterator.return?.(); }
});

test("lists a tool's outputJsonSchema only when it declares one", async () => {
  const typed = createTool({ name: "typed", description: "Typed", inputSchema: z.object({}), outputSchema: z.object({ n: z.number() }), execute: () => ({ n: 1 }) });
  const plain = createTool({ name: "plain", description: "Plain", inputSchema: z.object({}), execute: () => "done" });
  const agent = new Agent({ id: crypto.randomUUID(), model: new MockModel([]), tools: { typed, plain } });
  host = await start({ agents: [agent], server: { auth } });
  const tools = await (await fetch(`${host.url}/api/agents/${agent.id}/tools`, { headers: { "x-user": "alice" } })).json();
  expect(tools[0]).toMatchObject({ name: "typed", outputJsonSchema: { type: "object", properties: { n: { type: "number" } } } });
  expect(tools[1]).not.toHaveProperty("outputJsonSchema");
});
