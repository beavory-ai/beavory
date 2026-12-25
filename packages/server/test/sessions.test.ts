import { afterEach, expect, test, vi } from "vitest";
import { Agent, Controller, Session, createMemoryBackend, createTool, stream, type ExecutionReceipt, type PluginContext } from "@beavory/core";
import { z } from "zod";
import { MockModel } from "@beavory/core/testing";
import { RuntimeRegistry } from "../src/runtime/runtime-registry.js";
import { SessionRegistry } from "../src/runtime/session-registry.js";
import { start } from "./helpers.js";

let runtime: RuntimeRegistry;
let server: { shutdown(): Promise<void> } | undefined;
afterEach(async () => { await runtime?.dispose(); await server?.shutdown(); server = undefined; });
test("coalesces restoration and keeps one live Session until explicit close", async () => {
  const controller = new Controller({ id: crypto.randomUUID(), agent: new Agent({ id: crypto.randomUUID(), model: new MockModel([]) }) });
  runtime = new RuntimeRegistry({ controllers: [controller] });
  await controller.initialize();
  const original = await controller.createSession();
  const id = original.id;
  await original.dispose();
  const sessions = new SessionRegistry(runtime);
  const [a, b] = await Promise.all([sessions.get(controller.id, id), sessions.get(controller.id, id)]);
  expect(a).toBe(b);
  const thread = await a.thread.create();
  expect((await sessions.get(controller.id, id)).thread.getId()).toBe(thread.id);
  await sessions.close(controller.id, id);
  const restored = await sessions.get(controller.id, id);
  expect(restored).not.toBe(a);
  expect(restored.thread.getId()).toBe(thread.id);
});

test("PUT model takes { model, modelOptions } and rejects the old { modelId, options } body", async () => {
  const agent = new Agent({ id: crypto.randomUUID(), model: new MockModel([]) });
  const host = await start({ controllers: [new Controller({ id: agent.id, agent })] }); server = host.server;
  const { data: session } = await host.request(`/api/agents/${agent.id}/sessions`, "POST", {});
  const path = `/api/agents/${agent.id}/sessions/${session.id}/model`;
  const { data: [model] } = await host.request(path + "s");
  expect(await host.request(path, "PUT", { model: model.id, modelOptions: { temperature: 0 } })).toEqual({ status: 204, data: null });
  expect((await host.request(path)).data).toMatchObject({ id: model.id, options: { temperature: 0 } });
  for (const body of [{ modelId: model.id }, { modelId: model.id, options: {} }, {}, { model: "" }, { model: { providerId: "p" } }, { model: model.id, modelOptions: [] }])
    expect(await host.request(path, "PUT", body), JSON.stringify(body)).toMatchObject({ status: 400, data: { error: { code: "InvalidRequest" } } });
});

test("POST /sessions takes a model id, as core createSession and PUT /model do", async () => {
  const agent = new Agent({ id: crypto.randomUUID(), model: new MockModel([]) });
  const host = await start({ controllers: [new Controller({ id: agent.id, agent })] }); server = host.server;
  const path = `/api/agents/${agent.id}/sessions`;
  const { data: first } = await host.request(path, "POST", {});
  const { data: [model] } = await host.request(`${path}/${first.id}/models`);
  const created = await host.request(path, "POST", { model: model.id });
  expect(created.status).toBe(201);
  expect((await host.request(`${path}/${created.data.id}/model`)).data).toMatchObject({ id: model.id });
  expect(await host.request(path, "POST", { model: "" })).toMatchObject({ status: 400, data: { error: { code: "InvalidRequest" } } });
});

test("Session reads take ?scope like listSessions: a Session outside it is 404, and other query keys stay 400", async () => {
  const agent = new Agent({ id: crypto.randomUUID(), model: new MockModel([]) });
  const host = await start({ controllers: [new Controller({ id: agent.id, agent })] }); server = host.server;
  const { data: session } = await host.request(`/api/agents/${agent.id}/sessions`, "POST", { scope: { team: "a" } });
  const path = `/api/agents/${agent.id}/sessions/${session.id}`;
  const { data: thread } = await host.request(path + "/threads", "POST", {});
  const scope = (value: object) => "?scope=" + encodeURIComponent(JSON.stringify(value));
  const T = "/threads/" + thread.id;
  const threadReads = ["/threads", T, T + "/snapshot", T + "/history", T + "/checkpoints", T + "/streams", T + "/turns", T + "/model-attempts", T + "/tool-executions", T + "/interrupts"];
  for (const suffix of ["", "/queue", "/model", "/models", "/state", "/state/stream", ...threadReads]) {
    const read = async (query: string) => {
      const response = await fetch(host.url + path + suffix + query);
      await response.body?.cancel();
      return response.status;
    };
    expect(await read(scope({ team: "b" })), suffix).toBe(404);
    expect(await read(scope({ team: "a" })), suffix).toBe(200);
    expect(await read(""), suffix).toBe(200);
    expect(await read("?unknown=1"), suffix).toBe(400);
  }
  // A Thread read of one record takes ?scope as well, through the same Session lookup: these records do not exist.
  for (const suffix of [T + "/checkpoints/none", T + "/streams/none", T + "/interrupts/none"]) {
    for (const query of [scope({ team: "b" }), scope({ team: "a" })]) expect((await host.request(path + suffix + query)).status, suffix).toBe(404);
    expect((await host.request(path + suffix + "?unknown=1")).status, suffix).toBe(400);
  }
});

test("abort with a streamId cancels only that Session call, as its signal does in core: a queued input is discarded, a running one cancelled", async () => {
  const gate = Promise.withResolvers<void>();
  const model = new MockModel([{ text: "A", gate: gate.promise }, { text: "C" }]);
  const agent = new Agent({ id: crypto.randomUUID(), model });
  // A slow stream.cancel hook delays the cancelled outcome, so an answer before it is stored would show.
  const slowCancel = { id: "slow-cancel", setup(beavory: PluginContext) { beavory.hook(stream.cancel, () => new Promise<void>(done => setTimeout(done, 200))); } };
  const host = await start({ controllers: [new Controller({ id: agent.id, agent, plugins: [slowCancel] })] }); server = host.server;
  try {
    const { data: session } = await host.request(`/api/agents/${agent.id}/sessions`, "POST", {});
    const path = `/api/agents/${agent.id}/sessions/${session.id}`;
    const { data: thread } = await host.request(path + "/threads", "POST", {});
    const follow = async (input: string) => (await host.request(path + "/follow-up", "POST", { input })).data as { streamId: string };
    const a = await follow("A");
    await expect.poll(() => model.calls.length).toBe(1);
    const b = await follow("B");
    const c = await follow("C");
    expect(await host.request(path + "/abort", "POST", { streamId: b.streamId, reason: "not B" })).toEqual({ status: 204, data: null });
    expect((await host.request(path + "/queue")).data).toEqual({ count: 1, isEmpty: false });
    expect(await host.request(path + "/abort", "POST", { streamId: a.streamId, reason: "not A" })).toEqual({ status: 204, data: null });
    const stream = (id: string) => host.request(`${path}/threads/${thread.id}/streams/${id}`);
    // Like the Session abort, it answers once the cancelled outcome is stored.
    expect((await stream(a.streamId)).data).toMatchObject({ status: "cancelled", reason: "not A" });
    await expect.poll(async () => (await stream(c.streamId)).data?.status).toBe("completed");
    expect((await stream(a.streamId)).data).toMatchObject({ status: "cancelled", reason: "not A" });
    expect((await stream(b.streamId)).status).toBe(404);
    expect(await host.request(path + "/abort", "POST", { streamId: a.streamId })).toMatchObject({ status: 404, data: { error: { code: "StreamNotFound" } } });
    expect(await host.request(path + "/abort", "POST", { streamId: 1 })).toMatchObject({ status: 400 });
  } finally { gate.resolve(); }
});

test("the Session call registry detaches its observer and forgets its calls once the last call ends", async () => {
  const gate = Promise.withResolvers<void>();
  const model = new MockModel([{ text: "A", gate: gate.promise }, { text: "B" }]);
  const agent = new Agent({ id: crypto.randomUUID(), model });
  const host = await start({ controllers: [new Controller({ id: agent.id, agent })] }); server = host.server;
  let active = 0;
  const subscribe = Session.prototype.subscribe;
  const spy = vi.spyOn(Session.prototype, "subscribe").mockImplementation(function (this: Session, ...args: unknown[]) {
    const off = (subscribe as (...values: unknown[]) => () => void).apply(this, args);
    active++;
    let detached = false;
    return () => { if (!detached) { detached = true; active--; } off(); };
  } as typeof subscribe);
  try {
    const { data: session } = await host.request(`/api/agents/${agent.id}/sessions`, "POST", {});
    const path = `/api/agents/${agent.id}/sessions/${session.id}`;
    await host.request(path + "/threads", "POST", {});
    const before = active;
    const a = (await host.request(path + "/follow-up", "POST", { input: "A" })).data;
    const b = (await host.request(path + "/follow-up", "POST", { input: "B" })).data;
    expect(active).toBe(before + 1);
    gate.resolve();
    await expect.poll(async () => (await host.request(path + "/state")).data.status).toBe("completed");
    await expect.poll(() => active).toBe(before);
    for (const { streamId } of [a, b])
      expect(await host.request(path + "/abort", "POST", { streamId })).toMatchObject({ status: 404, data: { error: { code: "StreamNotFound" } } });
  } finally { gate.resolve(); spy.mockRestore(); }
});

/** POSTs a Session abort, or "no answer" when none came within a second. */
async function abortWithin(url: string, body: unknown): Promise<number | "no answer"> {
  try {
    const response = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(1000) });
    return response.status;
  } catch { return "no answer"; }
}

test("a streamId abort answers for a call whose admission failed synchronously", async () => {
  let allow = true;
  const gate = Promise.withResolvers<void>();
  const model = new MockModel([{ text: "A", gate: gate.promise }, { text: "unused" }]);
  // Context is parsed again at admission: this refine passes at follow-up and fails there.
  const contextSchema = z.object({ user: z.string() }).refine(() => allow, "access revoked");
  const agent = new Agent({ id: crypto.randomUUID(), model, contextSchema });
  const host = await start({ controllers: [new Controller({ id: agent.id, agent })] }); server = host.server;
  try {
    const { data: session } = await host.request(`/api/agents/${agent.id}/sessions`, "POST", {});
    const path = `/api/agents/${agent.id}/sessions/${session.id}`;
    await host.request(path + "/threads", "POST", {});
    await host.request(path + "/follow-up", "POST", { input: "A", options: { context: { user: "u" } } });
    await expect.poll(() => model.calls.length).toBe(1);
    const b = (await host.request(path + "/follow-up", "POST", { input: "B", options: { context: { user: "u" } } })).data;
    allow = false;
    gate.resolve();
    await expect.poll(async () => (await host.request(path + "/queue")).data.count).toBe(0);
    await expect.poll(async () => (await host.request(path + "/state")).data.error?.code).toBe("InvalidData");
    expect(await abortWithin(host.url + path + "/abort", { streamId: b.streamId })).toBe(404);
  } finally { gate.resolve(); }
});

test("a call that ends before its receipt is registered is not kept: its streamId abort answers 404", async () => {
  const model = new MockModel([{ text: "fast" }]);
  const agent = new Agent({ id: crypto.randomUUID(), model });
  const host = await start({ controllers: [new Controller({ id: agent.id, agent })] }); server = host.server;
  const followUp = (Session.prototype as unknown as { enqueue: Session["followUp"] }).enqueue;
  // The receipt reaches the route only after its execution ended.
  const spy = vi.spyOn(Session.prototype as unknown as { enqueue: Session["followUp"] }, "enqueue").mockImplementation(async function (this: Session, ...args: unknown[]) {
    const ended = new Promise<void>(done => { const off = this.subscribe(stream.end, () => { off(); done(); }); });
    const receipt = await (followUp as (...values: unknown[]) => Promise<ExecutionReceipt>).apply(this, args);
    await ended;
    return receipt;
  } as typeof followUp);
  try {
    const { data: session } = await host.request(`/api/agents/${agent.id}/sessions`, "POST", {});
    const path = `/api/agents/${agent.id}/sessions/${session.id}`;
    await host.request(path + "/threads", "POST", {});
    const { data: receipt } = await host.request(path + "/follow-up", "POST", { input: "go" });
    expect(await abortWithin(host.url + path + "/abort", { streamId: receipt.streamId })).toBe(404);
  } finally { spy.mockRestore(); }
});

test("a Session abort refuses a reason that cannot be stored, with or without a streamId, and stops nothing", async () => {
  const gate = Promise.withResolvers<void>(), model = new MockModel([{ text: "A", gate: gate.promise }]), agent = new Agent({ id: crypto.randomUUID(), model });
  const host = await start({ controllers: [new Controller({ id: agent.id, agent })] }); server = host.server;
  try {
    const { data: session } = await host.request(`/api/agents/${agent.id}/sessions`, "POST", {}), path = `/api/agents/${agent.id}/sessions/${session.id}`;
    await host.request(path + "/threads", "POST", {});
    const { data: { streamId } } = await host.request(path + "/follow-up", "POST", { input: "A" });
    await expect.poll(() => model.calls.length).toBe(1);
    for (const target of [{}, { streamId }])
      expect(await host.request(path + "/abort", "POST", { ...target, reason: "a\u0000b" })).toMatchObject({ status: 400, data: { error: { code: "InvalidData" } } });
    gate.resolve();
    await expect.poll(async () => (await host.request(path + "/state")).data.status).toBe("completed");
  } finally { gate.resolve(); }
});

test.each([["model", 0, 1, "running"], ["tool", 0, 1, "running"], ["tool", 1, 1, "interrupted"], ["model", 0, Infinity, "running"]] as const)("a streamId abort answers the error when the cancel cannot be stored (%s running, commit %s, %s refusals)", async (running, at, refusals, left) => {
  const backend = createMemoryBackend(), { commit } = backend.commits, reached = Promise.withResolvers<void>(), untilAborted = new Promise<void>(() => { });
  const wait = createTool({
    name: "wait", description: "Wait", inputSchema: z.object({}),
    execute: (_input, context) => new Promise<string>((_resolve, reject) => { context.signal.addEventListener("abort", () => reject(context.signal.reason)); reached.resolve(); }),
  });
  const model = new MockModel([running === "tool" ? { toolCalls: [{ name: "wait", input: {} }] } : { text: "A", gate: untilAborted }]), agent = new Agent({ id: crypto.randomUUID(), model, tools: { wait } });
  const host = await start({ controllers: [new Controller({ id: agent.id, agent, plugins: [{ id: "storage", setup(beavory: PluginContext) { beavory.storage.register(backend); } }] })] }); server = host.server;
  const { data: session } = await host.request(`/api/agents/${agent.id}/sessions`, "POST", {}), path = `/api/agents/${agent.id}/sessions/${session.id}`;
  await host.request(path + "/threads", "POST", {});
  const { data: { streamId } } = await host.request(path + "/follow-up", "POST", { input: "A" });
  await (running === "tool" ? reached.promise : expect.poll(() => model.calls.length).toBe(1));
  let commits = 0;
  backend.commits.commit = async (...args) => { if (commits++ >= at && commits <= at + refusals) throw new Error("storage down"); return commit(...args); };
  const { status } = await host.request(path + "/abort", "POST", { streamId, reason: "stop" });
  backend.commits.commit = commit;
  const thread = (await host.request(path + "/state")).data.threadId ?? (await host.request(path + "/threads")).data.items[0].id;
  const stored = await backend.executions.get("streams", streamId, { threadId: thread });
  // 204 promises that the execution ended.
  expect(stored!.status).toBe(left);
  expect(status).not.toBe(204);
  if (refusals === Infinity) expect(status).toBe(503);
});
