import { afterEach, expect, test, vi } from "vitest";
import { Agent, Controller, MemoryStorage } from "@beavory/core";
import { MockModel } from "@beavory/core/testing";
import { start } from "./helpers.js";
import type { Beavory } from "../src/index.js";
import { EventEnvelope, stateChanged, type RuntimeState } from "@beavory/core";
import { LatestStateWriter, SseTransport } from "../src/http/sse.js";
import { ErrorView } from "../src/http/error-view.js";
import express from "express";
import fastify from "fastify";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { BeavoryServer as ExpressServer } from "../src/framework/express.js";
import { BeavoryServer as FastifyServer } from "../src/framework/fastify.js";
let server: { shutdown(): Promise<void> };
afterEach(async () => { await server?.shutdown(); });

test("slow writes retain only the newest pending snapshot", async () => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const written: number[] = [];
  const writer = new LatestStateWriter(async event => { written.push(event.sequence!); await gate; });
  for (let sequence = 1; sequence <= 1000; sequence++) writer.push(new EventEnvelope(stateChanged,
    { state: {} as RuntimeState }, { sequence }));
  expect(written).toEqual([1]);
  writer.end(); release(); await writer.done;
  expect(written).toEqual([1, 1000]);
});

test("disconnect does not cancel or duplicate an Agent execution", async () => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const model = new MockModel([{ text: "finished after disconnect", gate }]);
  const agent = new Agent({ id: crypto.randomUUID(), model });
  const host = await start({ controllers: [new Controller({ id: agent.id, agent })] }); server = host.server;
  const response = await fetch(host.url + `/api/agents/${agent.id}/stream`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ input: "question" }),
  });
  const reader = response.body!.getReader();
  const { value } = await reader.read();
  const first = new TextDecoder().decode(value);
  const frame = JSON.parse(first.split("data: ")[1]!.split("\n")[0]!);
  await reader.cancel(); release();
  const { data: session } = await host.request(`/api/agents/${agent.id}/sessions`, "POST", {});
  const path = `/api/agents/${agent.id}/sessions/${session.id}/threads/${frame.threadId}/streams`;
  await expect.poll(async () => (await host.request(path)).data.items[0]?.status).toBe("completed");
  expect(model.calls).toHaveLength(1);
});

test("Agent stream returns state envelopes and completes with one model call", async () => {
  const model = new MockModel([{ text: "answer" }]);
  const agent = new Agent({ id: crypto.randomUUID(), model });
  const host = await start({ agents: [agent] }); server = host.server;
  const response = await fetch(host.url + `/api/agents/${agent.id}/stream`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ input: "question" }),
  });
  expect(response.headers.get("content-type")).toContain("text/event-stream");
  const data = await response.text();
  expect(data).toContain("event: state.changed");
  expect(data).toContain('"payload":{"state":');
  expect(data).toContain("answer");
  expect(data).toContain('"status":"completed"');
  expect(model.calls).toHaveLength(1);
});

test("Agent SSE delivers large snapshots without failing a fast viewer or the stored execution", async () => {
  const model = new MockModel([{ text: "x".repeat(4 * 1024 * 1024 + 1024) }]);
  const agent = new Agent({ id: crypto.randomUUID(), model });
  const host = await start({ controllers: [new Controller({ id: agent.id, agent })] }); server = host.server;
  const response = await fetch(host.url + `/api/agents/${agent.id}/stream`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ input: "question" }),
  });
  const frames = (await response.text()).split("\n").filter(line => line.startsWith("data: "))
    .map(line => JSON.parse(line.slice(6)));
  const final = frames.at(-1)!;
  expect(final.payload.state).toMatchObject({ status: "completed", error: null });
  expect(final.payload.state.messages.at(-1).content[0].text.length).toBe(4 * 1024 * 1024 + 1024);
  const c = `/api/agents/${agent.id}`;
  const { data: session } = await host.request(c + "/sessions", "POST", {});
  const path = c + `/sessions/${session.id}/threads/${final.threadId}/streams`;
  await expect.poll(async () => (await host.request(path)).data.items[0]?.status).toBe("completed");
  expect(model.calls).toHaveLength(1);
});

test("Session SSE initial snapshot and reconnect do not submit input", async () => {
  const host = await start(); server = host.server;
  const { data: [agent] } = await host.request("/api/agents");
  const c = `/api/agents/${agent.id}`;
  const { data: session } = await host.request(c + "/sessions", "POST", {});
  const s = c + "/sessions/" + session.id;
  for (let i = 0; i < 2; i++) {
    const response = await fetch(host.url + s + "/state/stream", { headers: { "Last-Event-ID": "old" } });
    const reader = response.body!.getReader();
    const { value } = await reader.read();
    expect(new TextDecoder().decode(value)).toContain('"status":"idle"');
    await reader.cancel();
  }
  expect((await host.request(s + "/queue")).data.count).toBe(0);
});

test("provider failure details are safe in state GET, execution records and SSE", async () => {
  const failure = Object.assign(new Error("sentinel secret credential"), { code: "NotFoundError", status: 404 });
  const model = new MockModel([{ error: failure }, { error: failure }]);
  const agent = new Agent({ id: crypto.randomUUID(), model });
  const host = await start({ controllers: [new Controller({ id: agent.id, agent })], server: { exposeErrors: false } }); server = host.server;
  const streamed = await fetch(host.url + `/api/agents/${agent.id}/stream`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ input: "fail" }),
  });
  const data = await streamed.text();
  expect(data).toContain('"source":"provider"'); expect(data).not.toContain("sentinel secret credential");
  const c = `/api/agents/${agent.id}`;
  const { data: session } = await host.request(c + "/sessions", "POST", {});
  const s = c + "/sessions/" + session.id;
  const { data: thread } = await host.request(s + "/threads", "POST", {});
  await host.request(s + "/follow-up", "POST", { input: "fail" });
  await expect.poll(async () => (await host.request(s + "/state")).data.status).toBe("failed");
  expect(JSON.stringify((await host.request(s + "/state")).data)).not.toContain("sentinel secret credential");
  expect(JSON.stringify((await host.request(s + "/threads/" + thread.id + "/streams")).data)).not.toContain("sentinel secret credential");
});

async function readBlocks(stream: ReadableStream<Uint8Array>) {
  const text = await new Response(stream).text();
  return text.split("\n\n").filter(Boolean).map(block => Object.fromEntries(block.split("\n").map(line => {
    const colon = line.indexOf(": ");
    return [line.slice(0, colon), line.slice(colon + 2)];
  })));
}

test("openEvents delivers every event in order", async () => {
  const transport = new SseTransport(new ErrorView());
  const stream = transport.openEvents((push, end) => {
    for (let index = 1; index <= 50; index++) push({ type: "tick", index });
    end();
    return () => { };
  });
  const blocks = await readBlocks(stream);
  expect(blocks.map(block => block.event)).toEqual(Array(50).fill("tick"));
  expect(blocks.map(block => Number(block.id))).toEqual(Array.from({ length: 50 }, (_value, index) => index + 1));
  expect(blocks.map(block => JSON.parse(block.data!).index)).toEqual(Array.from({ length: 50 }, (_value, index) => index + 1));
});

test("an event that is not JSON ends that viewer's stream without a warning", async () => {
  const warn = vi.spyOn(console, "warn");
  const unsubscribe = vi.fn();
  const transport = new SseTransport(new ErrorView());
  // The producer never ends the stream: only the failed write does.
  const stream = transport.openEvents(push => {
    push({ type: "a" }); push({ type: "b", data: 1n }); push({ type: "c" });
    return unsubscribe;
  });
  try {
    expect((await readBlocks(stream)).map(block => block.event)).toEqual(["a"]);
    expect(unsubscribe).toHaveBeenCalledTimes(1);
    expect(warn).not.toHaveBeenCalled();
  } finally { warn.mockRestore(); }
});

test("an idle event stream sends a keep-alive comment every 15 s and drops its timer when the viewer cancels", async () => {
  vi.useFakeTimers();
  try {
    const baseline = vi.getTimerCount();
    const reader = new SseTransport(new ErrorView()).openEvents(() => () => { }).getReader();
    let received: ReadableStreamReadResult<Uint8Array> | undefined;
    const next = reader.read().then(result => { received = result; return result; });
    await vi.advanceTimersByTimeAsync(14_999);
    expect(received).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(new TextDecoder().decode((await next).value)).toBe(": keep-alive\n\n");
    expect(vi.getTimerCount()).toBe(baseline + 1);
    await reader.cancel();
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount()).toBe(baseline);
  } finally { vi.useRealTimers(); }
});

test("a viewer that has not read the last keep-alive gets no more queued behind it", async () => {
  vi.useFakeTimers();
  try {
    const reader = new SseTransport(new ErrorView()).openEvents(() => () => { }).getReader();
    // Three intervals pass unread: only the first keep-alive is written, so they do not pile up in memory.
    await vi.advanceTimersByTimeAsync(45_000);
    expect(new TextDecoder().decode((await reader.read()).value)).toBe(": keep-alive\n\n");
    let second: ReadableStreamReadResult<Uint8Array> | undefined;
    void reader.read().then(result => { second = result; });
    await vi.advanceTimersByTimeAsync(0);
    expect(second).toBeUndefined();
    await reader.cancel();
  } finally { vi.useRealTimers(); }
});

test("openEvents on a closed transport detaches the viewer so the producer drops its events", async () => {
  const transport = new SseTransport(new ErrorView());
  transport.close();
  const unsubscribe = vi.fn();
  const subscribe = vi.fn(() => unsubscribe);
  const reader = transport.openEvents(subscribe).getReader();
  expect((await reader.read()).done).toBe(true);
  expect(subscribe).toHaveBeenCalledTimes(1);
  expect(unsubscribe).toHaveBeenCalledTimes(1);
});

/** Serves `beavory` through an adapter on a fresh app and listens on a random local port. */
async function adapterHost(beavory: Beavory, framework: "express" | "fastify") {
  const hostname = "127.0.0.1";
  if (framework === "express") {
    const app = express();
    const adapter = new ExpressServer({ app, beavory });
    await adapter.init();
    const listener = app.listen(0, hostname);
    await once(listener, "listening");
    const { port } = listener.address() as AddressInfo;
    return {
      url: `http://${hostname}:${port}`, shutdown: async () => {
        await adapter.shutdown();
        listener.closeAllConnections();
        await new Promise<void>(resolve => listener.close(() => resolve()));
        await beavory.shutdown();
      }
    };
  }
  const app = fastify();
  const adapter = new FastifyServer({ app, beavory });
  await adapter.init();
  const url = await app.listen({ port: 0, host: hostname });
  return { url, shutdown: async () => { await adapter.shutdown(); await app.close(); await beavory.shutdown(); } };
}

test.each([
  ["Hono adapter", undefined],
  ["Express adapter", (beavory: Beavory) => adapterHost(beavory, "express")],
  ["@beavory/server/fastify adapter", (beavory: Beavory) => adapterHost(beavory, "fastify")],
  ["standalone Fastify host", (beavory: Beavory) => beavory.listen(0, "127.0.0.1")],
] as const)("%s sends the stream and thread ids as headers before the first event", async (_host, boot) => {
  const failure = { error: Object.assign(new Error("429 Provider returned error"), { status: 429 }) };
  const model = new MockModel([{ text: "one" }, failure, { text: "recovered" }]);
  const agent = new Agent({ id: crypto.randomUUID(), model });
  const host = await start({ controllers: [new Controller({ id: agent.id, agent })] }, boot); server = host.server;
  const post = (body: unknown) => fetch(host.url + `/api/agents/${agent.id}/stream`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  });
  const ids = (response: Response) => [response.headers.get("beavory-stream-id"), response.headers.get("beavory-thread-id")];
  const events = async (response: Response) => (await response.text()).split("\n")
    .filter(line => line.startsWith("data: ")).map(line => JSON.parse(line.slice("data: ".length)));
  // Header values are percent-encoded, so an id outside ISO-8859-1 cannot break the response.
  // A lone surrogate could not be encoded: it is refused before anything runs.
  const lone = await post({ input: "hi", options: { id: "a\uD800" } });
  expect(lone.status).toBe(400);
  expect(await lone.json()).toMatchObject({ error: { code: "InvalidRequest", message: "id must be well-formed Unicode" } });
  expect(model.calls).toHaveLength(0);
  const named = await post({ input: "hi", options: { id: "Việt Nam" } });
  const [namedStream, namedThread] = ids(named);
  expect(namedStream).toBe(encodeURIComponent("Việt Nam"));
  const namedEvents = await events(named);
  expect(namedEvents[0]).toMatchObject({ streamId: "Việt Nam" });
  expect(decodeURIComponent(namedThread!)).toBe(namedEvents[0].threadId);
  const failed = await post({ input: "fail" });
  const [streamId, threadId] = ids(failed);
  expect(streamId).toMatch(/^[\w-]+$/);
  expect((await events(failed)).at(-1)).toMatchObject({ streamId, threadId, payload: { state: { status: "failed" } } });
  const recovered = await post({ recover: { threadId, streamId } });
  expect(ids(recovered)).toEqual([streamId, threadId]);
  expect((await events(recovered)).at(-1)).toMatchObject({ payload: { state: { status: "completed" } } });
  const { data: session } = await host.request(`/api/agents/${agent.id}/sessions`, "POST", {});
  const { data: thread } = await host.request(`/api/agents/${agent.id}/sessions/${session.id}/threads`, "POST", {});
  const state = await fetch(host.url + `/api/agents/${agent.id}/sessions/${session.id}/state/stream`);
  expect(state.headers.get("beavory-thread-id")).toBe(thread.id);
  expect(state.headers.get("beavory-stream-id")).toBeNull();
  await state.body!.cancel();
});

test("a new input's stream sends its ids as headers before admission", async () => {
  const backend = await new MemoryStorage().state();
  const acquire = backend.ownership.acquire.bind(backend.ownership);
  let gate: PromiseWithResolvers<void> | undefined;
  backend.ownership.acquire = async (...args) => { await gate?.promise; return acquire(...args); };
  const model = new MockModel([{ text: "one" }, { text: "two" }]);
  const agent = new Agent({ id: crypto.randomUUID(), model });
  const controller = new Controller({ id: agent.id, agent, storage: { state: async () => backend } });
  const host = await start({ controllers: [controller] }); server = host.server;
  const post = (body: unknown) => fetch(host.url + `/api/agents/${agent.id}/stream`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  });
  const pending = <T>(promise: Promise<T>) => Promise.race([promise, new Promise<"pending">(resolve => setTimeout(resolve, 200, "pending"))]);
  gate = Promise.withResolvers();
  const fresh = await pending(post({ input: "hi", options: { id: "fresh" } }));
  gate.resolve();
  expect(fresh).not.toBe("pending");
  const response = fresh as Response;
  expect(response.headers.get("beavory-stream-id")).toBe("fresh");
  const events = (await response.text()).split("\n").filter(line => line.startsWith("data: ")).map(line => JSON.parse(line.slice("data: ".length)));
  const threadId = response.headers.get("beavory-thread-id");
  expect(events.at(-1)).toMatchObject({ streamId: "fresh", threadId, payload: { state: { status: "completed" } } });
});
