import { afterEach, expect, test, vi } from "vitest";
import { Agent, Controller, AssistantMessage, MessageCodec, Session, BeavoryError, MemoryStorage, createTool } from "@beavory/core";
import { MockModel } from "@beavory/core/testing";
import { z } from "zod";
import { start } from "./helpers.js";
import { describeHttpError } from "../src/http/protocol.js";

let host: Awaited<ReturnType<typeof start>> | undefined;
afterEach(async () => { await host?.server.shutdown(); host = undefined; });

const ask = createTool({ payloadSchema: z.json(), name: "ask", description: "Choose", inputSchema: z.object({}), responseSchema: z.string(), execute: (_, context) => context.suspend({ question: "Choose" }) });
const askCall = { response: { message: MessageCodec.encode(new AssistantMessage([{ type: "tool-call", toolName: "ask", toolCallId: "call", arguments: {} }])) } };
function frames(text: string) { return text.split("\n").filter(line => line.startsWith("data: ")).map(line => JSON.parse(line.slice(6))); }
async function post(path: string, body: unknown) {
  return fetch(host!.url + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
}
async function controlled(script: ConstructorParameters<typeof MockModel>[0]) {
  const model = new MockModel(script);
  const agent = new Agent({ id: crypto.randomUUID(), model, tools: { ask } });
  host = await start({ controllers: [new Controller({ id: crypto.randomUUID(), agent })] });
  return { model, path: `/api/agents/${agent.id}` };
}

test.each(["generate", "stream"] as const)("%s resumes a suspended execution with a resume body and call options", async method => {
  const { model, path } = await controlled([askCall, { text: "resumed" }]);
  const suspended = await (await post(path + "/generate", { input: "choose" })).json();
  expect(suspended.status).toBe("suspended");
  const response = await post(path + "/" + method, {
    resume: { interrupt: { id: suspended.interrupt.id, threadId: suspended.threadId }, value: "yes" },
    options: { modelOptions: { temperature: 0.5 } },
  });
  expect(response.status).toBe(200);
  const result = method === "generate" ? await response.json() : frames(await response.text()).at(-1)!.payload.state;
  expect(result.status).toBe("completed");
  expect(model.calls[1]!.options).toEqual({ temperature: 0.5 });
});

test.each(["generate", "stream"] as const)("%s recovers a stream with a recover body", async method => {
  const { path } = await controlled([{ text: "done" }]);
  const finished = await (await post(path + "/generate", { input: "hello" })).json();
  const response = await post(path + "/" + method, { recover: { threadId: finished.threadId, streamId: finished.streamId } });
  expect(response.status).toBe(409);
  expect((await response.json()).error.code).toBe("AlreadyTerminal");
});

test("recover on an Agent without a Controller answers 409 RecoveryUnsupported", async () => {
  const agent = new Agent({ id: crypto.randomUUID(), model: new MockModel([]) });
  host = await start({ agents: [agent] });
  const response = await post(`/api/agents/${agent.id}/generate`, { recover: { threadId: "t", streamId: "s" } });
  expect(response.status).toBe(409);
  expect((await response.json()).error.code).toBe("RecoveryUnsupported");
});

test("continuation bodies are validated and the resume route is gone", async () => {
  const { path } = await controlled([]);
  const resume = { interrupt: { id: "i", threadId: "t" }, value: true };
  for (const value of [
    {}, { input: "x", resume }, { resume, recover: { threadId: "t", streamId: "s" } },
    { resume: { interrupt: { id: "i", threadId: "t" } } }, { resume: { interrupt: { id: "i" }, value: true } },
    { resume: { interrupt: { id: "i", threadId: "t", extra: 1 }, value: true } }, { resume: { ...resume, extra: 1 } },
    { resume: { interrupt: { id: 1, threadId: "t" }, value: true } }, { resume: "i" },
    { recover: { threadId: "t" } }, { recover: { threadId: "t", streamId: "" } },
    { resume, options: { id: "new" } }, { resume, options: { signal: true } },
  ]) for (const method of ["generate", "stream"]) expect((await post(path + "/" + method, value)).status, JSON.stringify(value)).toBe(400);
  const removed = await post(path + "/resume", { threadId: "t", interruptId: "i", value: true });
  expect(removed.status).toBe(404);
  expect((await removed.json()).error.code).toBe("NotFound");
});

test("rejected bodies name what is wrong", async () => {
  const { path } = await controlled([]);
  const message = async (route: string, value: unknown) => (await (await post(route, value)).json()).error.message;
  expect(await message(path + "/generate", {})).toBe("Provide exactly one of input, resume or recover");
  expect(await message(path + "/generate", { resume: { interrupt: { id: "i", threadId: "t", extra: 1 }, value: true } }))
    .toBe("resume.interrupt must be exactly { id, threadId }");
  expect(await message(path + "/stream", { resume: { interrupt: { id: "i", threadId: "t" } } })).toBe("resume must be exactly { interrupt, value }");
  expect(await message(path + "/stream", { recover: { threadId: "t" } })).toBe("recover must be exactly { threadId, streamId }");
  expect(await message(path + "/signals", { streamId: "s" })).toBe("content is required");
  const { data: session } = await host!.request(path + "/sessions", "POST", {});
  const s = path + "/sessions/" + session.id;
  expect(await message(s + "/signals", {})).toBe("content is required");
  expect(await message(s + "/resume", { interrupt: { id: "i", threadId: "t" }, value: 1 })).toBe("interrupt must be exactly { id }");
});

test("a continuation stream can be aborted through the abort route", async () => {
  const gate = Promise.withResolvers<void>();
  const { model, path } = await controlled([askCall, { gate: gate.promise, text: "never" }]);
  try {
    const suspended = await (await post(path + "/generate", { input: "choose" })).json();
    const streaming = await post(path + "/stream", { resume: { interrupt: { id: suspended.interrupt.id, threadId: suspended.threadId }, value: "yes" } });
    expect(streaming.status).toBe(200);
    await expect.poll(() => model.calls.length).toBe(2);
    // An empty reason records the default, as in core and for a graph run.
    expect((await post(path + "/streams/" + suspended.streamId + "/abort", { reason: "" })).status).toBe(204);
    expect(frames(await streaming.text()).at(-1)!.payload.state).toMatchObject({ status: "cancelled", reason: "Cancelled" });
  } finally { gate.resolve(); }
});

test("abort accepts a scope filter like signals", async () => {
  const gate = Promise.withResolvers<void>();
  const model = new MockModel([{ gate: gate.promise, text: "later" }]);
  const agent = new Agent({ id: crypto.randomUUID(), model });
  host = await start({ agents: [agent] });
  const path = `/api/agents/${agent.id}`;
  try {
    const streaming = await post(path + "/stream", { input: "work", options: { id: "abort-scoped", scope: { tenant: "a" } } });
    await expect.poll(() => model.calls.length).toBe(1);
    const abort = path + "/streams/abort-scoped/abort";
    expect((await post(abort, { scope: { tenant: "b" } })).status).toBe(404);
    expect((await post(abort, { scope: "a" })).status).toBe(400);
    expect((await post(abort, { scope: { tenant: "a" } })).status).toBe(204);
    expect(frames(await streaming.text()).at(-1)!.payload.state.status).toBe("cancelled");
  } finally { gate.resolve(); }
});

test("aborting an ended execution answers 409 AlreadyTerminal, and an unknown one 404, as for a graph run", async () => {
  const { path } = await controlled([{ text: "done" }]);
  const finished = await (await post(path + "/generate", { input: "hello", options: { scope: { tenant: "a" } } })).json();
  const ended = await post(path + "/streams/" + finished.streamId + "/abort", {});
  expect(ended.status).toBe(409);
  expect((await ended.json()).error.code).toBe("AlreadyTerminal");
  expect((await post(path + "/streams/" + finished.streamId + "/abort", { scope: { tenant: "b" } })).status).toBe(404);
  const missing = await post(path + "/streams/missing/abort", {});
  expect(missing.status).toBe(404);
  expect((await missing.json()).error.code).toBe("StreamNotFound");
});

test("after a restart, the abort route cancels a waiting Agent execution, and answers 404 for a Session's and 409 while another process holds it", async () => {
  const backend = await new MemoryStorage().state(), id = crypto.randomUUID();
  backend.close = async () => { };
  const serve = async () => {
    const agent = new Agent({ id, model: new MockModel([askCall, askCall]), tools: { ask } });
    host = await start({ controllers: [new Controller({ id: crypto.randomUUID(), agent, storage: { state: async () => backend } })] });
  };
  await serve();
  const path = `/api/agents/${id}`, direct = await (await post(path + "/generate", { input: "choose" })).json();
  const { data: session } = await host!.request(path + "/sessions", "POST", {}), s = `${path}/sessions/${session.id}`;
  await host!.request(s + "/threads", "POST", {});
  const { data: owned } = await host!.request(s + "/follow-up", "POST", { input: "choose" });
  await expect.poll(async () => (await host!.request(s + "/state")).data.status).toBe("suspended");
  const { data: { interrupt } } = await host!.request(s + "/state");
  await host!.server.shutdown();
  await serve();
  const abort = async (streamId: string) => {
    const response = await post(`${path}/streams/${streamId}/abort`, { reason: "after a restart" });
    return [response.status, response.status === 204 ? null : (await response.json()).error.code];
  };
  expect(await abort(owned.streamId)).toEqual([404, "StreamNotFound"]);
  for (const body of [{ recover: owned }, { resume: { interrupt: { id: interrupt.id, threadId: owned.threadId }, value: "yes" } }]) for (const method of ["generate", "stream"]) {
    const response = await post(`${path}/${method}`, body);
    expect([response.status, (await response.json()).error.code]).toEqual([404, "StreamNotFound"]);
  }
  const lease = await backend.ownership.acquire({ threadId: direct.threadId, ownerToken: "another process", ttlMs: 60_000 });
  expect(await abort(direct.streamId)).toEqual([409, "OwnerActive"]);
  await backend.ownership.release(lease);
  expect(await abort(direct.streamId)).toEqual([204, null]);
  expect(await backend.executions.get("streams", direct.streamId)).toMatchObject({ status: "cancelled", reason: "after a restart" });
  expect(await abort(direct.streamId)).toEqual([409, "AlreadyTerminal"]);
});

test("Agent signals accept a scope filter like abort", async () => {
  const gate = Promise.withResolvers<void>();
  const model = new MockModel([{ gate: gate.promise, text: "later" }]);
  const agent = new Agent({ id: crypto.randomUUID(), model });
  host = await start({ agents: [agent] });
  const path = `/api/agents/${agent.id}`;
  const streaming = await post(path + "/stream", { input: "work", options: { id: "scoped-stream", scope: { tenant: "a" } } });
  await expect.poll(() => model.calls.length).toBe(1);
  expect((await post(path + "/signals", { streamId: "scoped-stream", scope: { tenant: "b" }, content: "foreign" })).status).toBe(404);
  expect((await post(path + "/signals", { streamId: "scoped-stream", scope: { tenant: "a" }, content: "own" })).status).toBe(204);
  expect((await post(path + "/signals", { streamId: "scoped-stream", scope: "a", content: "own" })).status).toBe(400);
  gate.resolve();
  await streaming.text();
});

test("Session follow-up, resume and recover take call options; signals reach the selected Thread", async () => {
  const gate = Promise.withResolvers<void>();
  const { model, path } = await controlled([askCall, { text: "resumed" }, { gate: gate.promise, text: "signalled" }]);
  const { data: session } = await host!.request(path + "/sessions", "POST", {});
  const s = path + "/sessions/" + session.id;
  expect((await host!.request(s + "/signals", "POST", { content: "early" })).status).toBe(409);
  await host!.request(s + "/threads", "POST", {});
  const options = { modelOptions: { temperature: 0.1 }, context: { tenant: "a" }, limits: { maxTurns: 4 } };
  const followUp = vi.spyOn(Session.prototype as unknown as { enqueue: Session["followUp"] }, "enqueue");
  const receipt = await host!.request(s + "/follow-up", "POST", { input: "choose", options });
  expect(receipt.status).toBe(202);
  expect(followUp).toHaveBeenCalledWith("choose", { ...options, signal: expect.any(AbortSignal) });
  followUp.mockRestore();
  await expect.poll(async () => (await host!.request(s + "/state")).data.status).toBe("suspended");
  expect(model.calls[0]!.options).toEqual({ temperature: 0.1 });
  const state = (await host!.request(s + "/state")).data;
  expect((await host!.request(s + "/resume", "POST", { interruptId: state.interrupt.id, value: "yes" })).status).toBe(400);
  const resumed = await host!.request(s + "/resume", "POST", { interrupt: { id: state.interrupt.id }, value: "yes", options: { modelOptions: { temperature: 0.2 } } });
  expect(resumed.status).toBe(202);
  await expect.poll(async () => (await host!.request(s + "/state")).data.status).toBe("completed");
  expect(model.calls[1]!.options).toEqual({ temperature: 0.2 });
  const recovered = await host!.request(s + "/recover", "POST", { streamId: receipt.data.streamId, options: { limits: { maxTurns: 2 } } });
  expect(recovered).toMatchObject({ status: 409, data: { error: { code: "AlreadyTerminal" } } });
  for (const [route, value] of [
    ["/follow-up", { input: "x", options: { scope: {} } }], ["/follow-up", { input: "x", options: { id: "new" } }],
    ["/resume", { interrupt: { id: "i", extra: 1 }, value: 1 }], ["/resume", { interrupt: { id: "i" } }],
    ["/recover", { streamId: "s", options: [] }], ["/signals", { content: "x", threadId: "t" }], ["/signals", {}],
  ] as const) expect((await host!.request(s + route, "POST", value)).status, route + JSON.stringify(value)).toBe(400);
  expect((await host!.request(s + "/signals", "POST", { content: "note", persist: true })).status).toBe(204);
  await expect.poll(() => model.calls.length).toBe(3);
  expect(JSON.stringify(model.calls[2]!.messages)).toContain("note");
  gate.resolve();
});

test("disabledTools reaches Agent and Session runs, and a wrong list answers 400", async () => {
  const { model, path } = await controlled([{ text: "one" }, { text: "two" }]);
  const options = { disabledTools: ["ask"] };
  expect((await host!.request(path + "/generate", "POST", { input: "hi", options })).data.status).toBe("completed");
  const { data: session } = await host!.request(path + "/sessions", "POST", {});
  const s = path + "/sessions/" + session.id;
  await host!.request(s + "/threads", "POST", {});
  expect((await host!.request(s + "/follow-up", "POST", { input: "hi", options })).status).toBe(202);
  await expect.poll(async () => (await host!.request(s + "/state")).data.status).toBe("completed");
  for (const call of model.calls) expect(call.tools.map(({ name }) => name)).not.toContain("ask");
  for (const [disabledTools, code] of [["ask", "InvalidConfiguration"], [[1], "InvalidConfiguration"], [["aks"], "UnknownTool"]] as const)
    for (const route of [path + "/generate", s + "/follow-up"])
      expect(await host!.request(route, "POST", { input: "hi", options: { disabledTools } }), route).toMatchObject({ status: 400, data: { error: { code } } });
  expect(model.calls).toHaveLength(2);
});

test("Session follow-up, resume and recover take outputJsonSchema", async () => {
  const outputJsonSchema = { type: "object", properties: { n: { type: "number" } }, required: ["n"], additionalProperties: false };
  const failure = { error: Object.assign(new Error("429 Provider returned error"), { status: 429 }) };
  const { model, path } = await controlled([askCall, { text: '{"n":3}' }, failure, { text: '{"n":4}' }]);
  const { data: session } = await host!.request(path + "/sessions", "POST", {});
  const s = path + "/sessions/" + session.id;
  await host!.request(s + "/threads", "POST", {});
  const state = async () => (await host!.request(s + "/state")).data;
  expect((await host!.request(s + "/follow-up", "POST", { input: "choose", options: { outputJsonSchema } })).status).toBe(202);
  await expect.poll(async () => (await state()).status).toBe("suspended");
  const resumed = await host!.request(s + "/resume", "POST", { interrupt: { id: (await state()).interrupt.id }, value: "yes", options: { outputJsonSchema } });
  expect(resumed.status).toBe(202);
  await expect.poll(async () => (await state()).status).toBe("completed");
  expect((await state()).output).toEqual({ n: 3 });
  // Recover must ask for the output the failed execution asked for.
  const failed = await host!.request(s + "/follow-up", "POST", { input: "again", options: { outputJsonSchema } });
  await expect.poll(async () => (await state()).status).toBe("failed");
  expect((await host!.request(s + "/recover", "POST", { streamId: failed.data.streamId, options: { outputJsonSchema } })).status).toBe(202);
  await expect.poll(async () => (await state()).status).toBe("completed");
  expect((await state()).output).toEqual({ n: 4 });
  expect(model.calls.map(call => call.output?.jsonSchema.required ?? null)).toEqual([["n"], ["n"], ["n"], ["n"]]);
  const rejected = await host!.request(s + "/follow-up", "POST", { input: "x", options: { outputJsonSchema: { type: "object", properties: { a: { $ref: "https://schemas.invalid/a.json" } } } } });
  expect(rejected).toMatchObject({ status: 400, data: { error: { code: "InvalidRequest" } } });
  expect(model.calls).toHaveLength(4);
});

test("core error codes that used to answer 500 have deliberate statuses", () => {
  const log = vi.spyOn(console, "error").mockImplementation(() => { });
  try {
    for (const [code, status] of [
      ["EffectKeyConflict", 409], ["RecoveryUnsupported", 409], ["InvalidModelStream", 502],
      ["AdmissionFailed", 500], ["InvalidHookResult", 500], ["InvalidToolResult", 500],
    ] as const) expect(describeHttpError(new BeavoryError(code, "x")).status, code).toBe(status);
  } finally { log.mockRestore(); }
});
