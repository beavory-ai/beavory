import { afterEach, expect, test } from "vitest";
import { Agent, Controller, defineRecord, defineTool, AssistantMessage, MessageCodec, TessarError, type ModelAdapter } from "@tessar/core";
import { MockModel } from "@tessar/core/testing";
import { TessarClient, TessarClientError, type StateEvent, type StateStream } from "@tessar/client";
import { z } from "zod";
import { END, Graph, MemoryGraphStore, append, defineNodeInterruption, last as lastValue } from "@tessar/graph";
import { Tessar } from "@tessar/server";
import { start, startServer } from "../../packages/server/test/helpers.js";

/** How long the early-abort test waits for an expected abort answer before failing. */
const ABORT_ANSWER_MS = 5000;

let server: Awaited<ReturnType<typeof start>>["server"] | undefined;
const observers: AbortController[] = [];
afterEach(async () => { for (const observer of observers.splice(0)) observer.abort(); await server?.shutdown(); server = undefined; });
function watch() { const control = new AbortController(); observers.push(control); return control; }
async function last(stream: StateStream): Promise<StateEvent> {
  let final: StateEvent | undefined;
  for await (const event of stream) final = event;
  if (!final) throw Error("No state received");
  return final;
}
async function completed(stream: StateStream): Promise<StateEvent> {
  for await (const event of stream) if (event.payload.state.status === "completed") return event;
  throw Error("Stream ended before completion");
}

test("client supports direct Agents without inventing Controllers and preserves execution errors as data", async () => {
  const model = new MockModel([{ text: "generated" }, { text: "streamed" }, { error: new Error("provider failed") }, { error: new Error("provider failed") }]);
  const agent = new Agent({ id: "direct", model });
  const host = await start({ agents: [agent] }); server = host.server;
  const client = new TessarClient({ baseURL: host.url });
  expect((await client.listAgents())[0]).toMatchObject({ id: "direct", links: {} });
  await expect(client.getAgent("direct").sessions.create()).rejects.toMatchObject({ status: 404, remote: { code: "SessionsNotSupported" } });
  expect((await client.getAgent("direct").generate("one")).status).toBe("completed");
  const result = await last(await client.getAgent("direct").stream("two"));
  expect(result.payload.state.status).toBe("completed");
  expect(JSON.stringify(result)).toContain("streamed");
  expect(await client.getAgent("direct").generate("three")).toMatchObject({ status: "failed", error: { source: "provider" } });
  const failed = await last(await client.getAgent("direct").stream("four"));
  expect(failed.payload.state.status).toBe("failed");
  expect(failed.payload.state.error?.source).toBe("provider");
  await expect(client.getAgent("missing").info()).rejects.toMatchObject({ status: 404, remote: { code: "NotFound" } });
});

test("client asks for structured output with a zod schema, as core does", async () => {
  const model = new MockModel([{ text: '{"n":3}' }, { text: '{"n":4}' }]);
  const host = await start({ agents: [new Agent({ id: "structured", model })] }); server = host.server;
  const agent = new TessarClient({ baseURL: host.url }).getAgent("structured");
  const outputSchema = z.object({ n: z.number() });
  expect(await agent.generate("count", { outputSchema })).toMatchObject({ status: "completed", output: { n: 3 } });
  expect((await last(await agent.stream("count", { outputSchema }))).payload.state.output).toEqual({ n: 4 });
  expect(model.calls).toHaveLength(2);
});

test("common zod output shapes pass the server's limits and come back parsed", async () => {
  const outputSchema = z.object({
    title: z.string().min(1).max(200).describe("A short title"), count: z.number().int().min(0), score: z.number(), done: z.boolean(), tags: z.array(z.string()), link: z.url(),
    note: z.string().nullable(), extra: z.string().optional(), level: z.enum(["low", "high"]), kind: z.literal("bug"),
    code: z.literal([1, "two", true, null]), size: z.union([z.literal("s"), z.literal(2)]), maybe: z.union([z.literal(1), z.literal(2)]).nullable(),
    owner: z.object({ name: z.string(), team: z.object({ id: z.number() }) }), unit: z.string().default("kg"),
  });
  const answer = {
    title: "t", count: 2, score: 0.5, done: true, tags: ["a"], link: "https://example.com/a", note: null, level: "high", kind: "bug",
    code: null, size: 2, maybe: null, owner: { name: "Ann", team: { id: 1 } }, unit: "g",
  };
  const model = new MockModel([{ text: JSON.stringify(answer) }]);
  const host = await start({ agents: [new Agent({ id: "shapes", model })] }); server = host.server;
  const result = await new TessarClient({ baseURL: host.url }).getAgent("shapes").generate("go", { outputSchema });
  expect(result).toMatchObject({ status: "completed", output: answer });
  expect(result.output!.owner.team.id).toBe(1);
});

test("zod string formats pass and come back parsed by the full schema", async () => {
  const outputSchema = z.object({ email: z.email(), id: z.uuid(), at: z.iso.datetime() });
  const answer = { email: "ann@example.com", id: "4c5c1d0e-2b4f-4a8e-9a3c-0f6f4e1b2c3d", at: "2026-12-21T10:00:00Z" };
  const model = new MockModel([{ text: JSON.stringify(answer) }, { text: JSON.stringify({ ...answer, email: "not an email" }) }, { text: JSON.stringify({ ...answer, email: "still not" }) }]);
  const host = await start({ agents: [new Agent({ id: "formats", model })] }); server = host.server;
  const agent = new TessarClient({ baseURL: host.url }).getAgent("formats");
  expect(await agent.generate("go", { outputSchema })).toMatchObject({ status: "completed", output: answer });
  // The server checks each field with Zod's format: a wrong email is repaired, then fails, never reaching the client's parse.
  expect(await agent.generate("go", { outputSchema })).toMatchObject({ status: "failed", error: { code: "InvalidData" } });
});

test.each([
  ["a pattern", z.object({ a: z.string().regex(/^a+$/) }), '"pattern"'],
  ["a string check the server cannot run", z.object({ a: z.string().startsWith("x") }), '"pattern"'],
  ["a union of objects", z.object({ a: z.union([z.object({ b: z.string() }), z.object({ c: z.number() })]) }), '"anyOf"'],
  ["a record", z.object({ a: z.record(z.string(), z.number()) }), '"propertyNames"'],
])("a zod schema with %s is refused with a 400 naming the keyword, before any model call", async (_, outputSchema, keyword) => {
  const model = new MockModel([]);
  const host = await start({ agents: [new Agent({ id: "refused", model })] }); server = host.server;
  const agent = new TessarClient({ baseURL: host.url }).getAgent("refused");
  for (const call of [() => agent.generate("go", { outputSchema }), () => agent.stream("go", { outputSchema })])
    await expect(call()).rejects.toMatchObject({ status: 400, remote: { code: "InvalidRequest", message: expect.stringContaining(keyword) } });
  expect(model.calls).toHaveLength(0);
});

test("client receives a complete large answer without a false slow-consumer failure", async () => {
  const agent = new Agent({ id: "large-answer", model: new MockModel([{ text: "x".repeat(4 * 1024 * 1024 + 1024) }]) });
  const host = await start({ agents: [agent] }); server = host.server;
  const client = new TessarClient({ baseURL: host.url });
  const result = await last(await client.getAgent(agent.id).stream("question"));
  expect(result.payload.state).toMatchObject({ status: "completed", error: null });
  const answer = result.payload.state.messages.at(-1)?.content.find(part => part.type === "text");
  expect(answer?.text.length).toBe(4 * 1024 * 1024 + 1024);
});

test("prefixed server enforces headers on JSON and SSE", async () => {
  const host = await start({ server: { prefix: "/tessar" } }, tessar => startServer(tessar, app => {
    app.use("/tessar/*", async (c, next) => {
      if (c.req.header("authorization") !== "Bearer test") return c.json({ denied: true }, 401);
      await next();
    });
  })); server = host.server;
  const baseURL = host.url + "/tessar";
  await expect(new TessarClient({ baseURL }).listAgents()).rejects.toMatchObject({ status: 401 });
  const client = new TessarClient({ baseURL, headers: { authorization: "Bearer test" } });
  const [info] = await client.listAgents();
  expect((await last(await client.getAgent(info!.id).stream("hi"))).payload.state.status).toBe("completed");
});

test("eager state subscription, multiple turns, history/model/records and fresh client restoration", async () => {
  const model = new MockModel([{ text: "first" }, { text: "second" }]);
  const owned = new Agent({ id: "owned", model });
  const direct = new Agent({ id: "independent", model: new MockModel([]) });
  const notes = defineRecord({ namespace: "notes", schema: z.object({ saved: z.boolean() }) });
  const host = await start({ agents: [direct], controllers: [new Controller({ id: "main", agent: owned, records: [notes] })] }); server = host.server;
  const client = new TessarClient({ baseURL: host.url });
  expect((await client.getAgent("owned").info()).links).toEqual({ sessions: "/api/agents/owned/sessions" });
  const agent = client.getAgent("owned");
  const session = await agent.sessions.create({ metadata: { purpose: "test" } });
  const thread = await session.thread.create({ title: "Conversation" });
  expect((await session.info()).selectedThreadId).toBe(thread.id);
  const stream = await session.state.stream({ signal: watch().signal });
  // Deliberately send before iteration: opening the stream must already subscribe.
  expect((await session.followUp("first question")).threadId).toBe(thread.id);
  expect(JSON.stringify(await completed(stream))).toContain("first");
  expect((await session.model.info()).name).toBe("test");
  const [selected] = await session.model.list();
  await session.model.switch(selected!.id);
  const second = await session.state.stream({ signal: watch().signal });
  // Consume the previous terminal snapshot before asking for the next turn.
  const iterator = second[Symbol.asyncIterator]();
  expect((await iterator.next()).value?.payload.state.status).toBe("completed");
  await session.followUp("second question");
  let found = false;
  while (!found) {
    const next = await iterator.next();
    if (next.done) throw Error("Unexpected observation EOF");
    found = next.value.payload.state.status === "completed" && JSON.stringify(next.value).includes("second");
  }
  await iterator.return!();
  expect(model.calls).toHaveLength(2);
  expect((await thread.getHistory()).items).toHaveLength(4);
  expect((await thread.listStreams()).items).toHaveLength(2);
  expect((await thread.listTurns()).items).toHaveLength(2);
  expect((await thread.listModelAttempts()).items).toHaveLength(2);
  expect((await thread.listToolExecutions()).items).toHaveLength(0);
  expect((await thread.listInterrupts()).items).toHaveLength(0);
  expect((await thread.snapshot()).id).toBeTruthy();
  expect((await thread.listCheckpoints()).items.length).toBeGreaterThan(0);
  const record = await agent.records.append({ namespace: "notes", data: { saved: true } });
  expect((await agent.records.get("notes", record.id)).data).toEqual({ saved: true });
  expect((await agent.records.list({ namespace: "notes" })).items).toHaveLength(1);
  const fresh = new TessarClient({ baseURL: host.url }).getAgent("owned").sessions.get(session.id);
  expect((await fresh.info()).selectedThreadId).toBe(thread.id);
  expect(JSON.stringify(await completed(await fresh.state.stream({ signal: watch().signal })))).toContain("second");
  expect(model.calls).toHaveLength(2);
  await session.dispose();
});

test("client retries a failed Session execution with recover over HTTP", async () => {
  const model = new MockModel([{ error: Object.assign(new Error("429 Provider returned error"), { status: 429 }) }, { text: "answer" }]);
  const host = await start({ controllers: [new Controller({ id: "retry", agent: new Agent({ id: "retrying", model }) })] }); server = host.server;
  const session = await new TessarClient({ baseURL: host.url }).getAgent("retrying").sessions.create();
  const thread = await session.thread.create();
  const failed = await session.state.stream({ signal: watch().signal });
  const first = await session.followUp("Hello");
  for await (const event of failed) if (event.payload.state.status === "failed") break;
  const retried = await session.state.stream({ signal: watch().signal });
  expect((await session.recover({ streamId: first.streamId })).streamId).toBe(first.streamId);
  expect(JSON.stringify(await completed(retried))).toContain("answer");
  expect((await thread.getHistory()).items.map(message => message.role)).toEqual(["user", "assistant"]);
  expect((await thread.listStreams()).items).toMatchObject([{ id: first.streamId, status: "completed" }]);
  await expect(session.recover({ streamId: first.streamId })).rejects.toMatchObject({ status: 409, remote: { code: "AlreadyTerminal" } });
});

test("client Session and Thread reads take a scope: a Session outside it is 404, as core getSession({ scope }) finds none", async () => {
  const host = await start({ controllers: [new Controller({ id: "scoped", agent: new Agent({ id: "scoped-agent", model: new MockModel([]) }) })] }); server = host.server;
  const session = await new TessarClient({ baseURL: host.url }).getAgent("scoped-agent").sessions.create({ scope: { team: "a" } });
  const thread = await session.thread.create();
  const [mine, other] = [{ scope: { team: "a" } }, { scope: { team: "b" } }];
  expect(await session.info(mine)).toMatchObject({ id: session.id, scope: { team: "a" } });
  expect(await thread.info(mine)).toMatchObject({ id: thread.id });
  const reads = [
    () => session.info(other), () => session.queue.count(other), () => session.model.info(other), () => session.model.list(other),
    () => session.state.get(other), () => session.state.stream(other), () => session.thread.list(other),
    () => thread.info(other), () => thread.snapshot(other), () => thread.getHistory(other), () => thread.listStreams(other),
  ];
  for (const read of reads) await expect(read()).rejects.toMatchObject({ status: 404 });
});

test("disconnect and cancellation before iteration do not abort execution; viewers and selections stay independent", async () => {
  let release!: () => void;
  const gate = new Promise<void>(done => { release = done; });
  const model = new MockModel([{ text: "finished despite disconnect", gate }]);
  const agent = new Agent({ id: "worker", model });
  const host = await start({ controllers: [new Controller({ id: "main", agent })] }); server = host.server;
  const sessions = new TessarClient({ baseURL: host.url }).getAgent("worker").sessions;
  const a = await sessions.create(), b = await sessions.create();
  const thread = await a.thread.create();
  await b.thread.switch(thread.id);
  const disconnected = watch();
  await a.state.stream({ signal: disconnected.signal });
  disconnected.abort();
  const viewer = await b.state.stream({ signal: watch().signal });
  await a.followUp("work");
  await expect.poll(() => model.calls.length).toBe(1);
  expect((await a.state.get()).status).toBe("running");
  release();
  expect(JSON.stringify(await completed(viewer))).toContain("finished despite disconnect");
  const other = await a.thread.create();
  expect(other.id).not.toBe(thread.id);
  expect((await b.info()).selectedThreadId).toBe(thread.id);
  expect((await a.info()).selectedThreadId).toBe(other.id);
});

test("independent Agent resumes through generate and stream with core's resume input", async () => {
  const ask = defineTool({ payloadSchema: z.json(), name: "ask", description: "Choose", inputSchema: z.object({}), responseSchema: z.string(), execute: (_, context) => context.suspend({ question: "Choose" }) });
  const call = { response: { message: MessageCodec.encode(new AssistantMessage([{ type: "tool-call", toolName: "ask", toolCallId: "call", arguments: {} }])) } };
  const model = new MockModel([call, { text: "resumed" }, call, { text: "resumed again" }]);
  const host = await start({ agents: [new Agent({ id: "ask", model, tools: { ask } })] }); server = host.server;
  const agent = new TessarClient({ baseURL: host.url }).getAgent("ask");
  const suspended = await last(await agent.stream("ask"));
  expect(suspended.payload.state.status).toBe("suspended");
  const interrupt = { id: suspended.payload.state.interrupt!.id, threadId: suspended.threadId! };
  const resumed = await last(await agent.stream({ resume: { interrupt, value: "yes" } }, { modelOptions: { temperature: 0.4 } }));
  expect(resumed.payload.state.status).toBe("completed");
  expect(model.calls[1]!.options).toEqual({ temperature: 0.4 });
  const outcome = await agent.generate("ask again");
  expect(outcome.status).toBe("suspended");
  expect(await agent.generate({ resume: { interrupt: outcome.interrupt!, value: "yes" } })).toMatchObject({ status: "completed" });
  expect(model.calls).toHaveLength(4);
  await expect(agent.generate({ recover: { threadId: outcome.threadId, streamId: outcome.streamId } }))
    .rejects.toMatchObject({ status: 409, remote: { code: "RecoveryUnsupported" } });
});

test("client recovers a failed Agent execution through generate and stream", async () => {
  const failure = { error: Object.assign(new Error("429 Provider returned error"), { status: 429 }) };
  const model = new MockModel([failure, { text: "answer" }, failure, { text: "streamed answer" }]);
  const host = await start({ controllers: [new Controller({ id: "recovering", agent: new Agent({ id: "recoverable", model }) })] }); server = host.server;
  const agent = new TessarClient({ baseURL: host.url }).getAgent("recoverable");
  const failed = await agent.generate("Hello");
  expect(failed.status).toBe("failed");
  const recover = { recover: { threadId: failed.threadId, streamId: failed.streamId } };
  expect(await agent.generate(recover, { limits: { maxModelAttempts: 4 } })).toMatchObject({ status: "completed", streamId: failed.streamId });
  await expect(agent.generate(recover)).rejects.toMatchObject({ status: 409, remote: { code: "AlreadyTerminal" } });
  const streamed = await last(await agent.stream("Again"));
  expect(streamed.payload.state.status).toBe("failed");
  const recovered = await last(await agent.stream({ recover: { threadId: streamed.threadId!, streamId: streamed.streamId! } }));
  expect(recovered.payload.state.status).toBe("completed");
  expect(JSON.stringify(recovered)).toContain("streamed answer");
});

test("Session follow-up, resume and recover send call options and signals reach the selected Thread over HTTP", async () => {
  const ask = defineTool({ payloadSchema: z.json(), name: "ask", description: "Choose", inputSchema: z.object({}), responseSchema: z.string(), execute: (_, context) => context.suspend({ question: "Choose" }) });
  const call = { response: { message: MessageCodec.encode(new AssistantMessage([{ type: "tool-call", toolName: "ask", toolCallId: "call", arguments: {} }])) } };
  const model = new MockModel([call, { text: "resumed" }, { text: "noted" }]);
  const host = await start({ controllers: [new Controller({ id: "options", agent: new Agent({ id: "options-agent", model, tools: { ask } }) })] }); server = host.server;
  const session = await new TessarClient({ baseURL: host.url }).getAgent("options-agent").sessions.create();
  await session.thread.create();
  const receipt = await session.followUp("ask", { modelOptions: { temperature: 0.1 }, context: { tenant: "a" }, limits: { maxTurns: 4 } });
  await expect.poll(async () => (await session.state.get()).status).toBe("suspended");
  expect(model.calls[0]!.options).toEqual({ temperature: 0.1 });
  const { interrupt } = await session.state.get();
  expect((await session.resume({ interrupt: interrupt!, value: "yes" }, { modelOptions: { temperature: 0.2 } })).streamId).toBe(receipt.streamId);
  await expect.poll(async () => (await session.state.get()).status).toBe("completed");
  expect(model.calls[1]!.options).toEqual({ temperature: 0.2 });
  await expect(session.recover({ streamId: receipt.streamId }, { limits: { maxTurns: 2 } }))
    .rejects.toMatchObject({ status: 409, remote: { code: "AlreadyTerminal" } });
  await session.sendSignal({ content: "remember this", persist: true });
  await expect.poll(() => model.calls.length).toBe(3);
  expect(JSON.stringify(model.calls[2]!.messages)).toContain("remember this");
  await session.dispose();
});

test("a Session call's signal discards its queued input or cancels its running execution and keeps the rest of the queue, as in core", async () => {
  const model = new MockModel([{ gate: new Promise<void>(() => { }), text: "never" }, { text: "C done" }]);
  const host = await start({ controllers: [new Controller({ id: "signals", agent: new Agent({ id: "signalled", model }) })] }); server = host.server;
  const session = await new TessarClient({ baseURL: host.url }).getAgent("signalled").sessions.create();
  const thread = await session.thread.create();
  const [stopA, stopB] = [new AbortController(), new AbortController()];
  const a = await session.followUp("A", { signal: stopA.signal });
  await expect.poll(() => model.calls.length).toBe(1);
  const b = await session.followUp("B", { signal: stopB.signal });
  const c = await session.followUp("C");
  stopB.abort("not B");
  await expect.poll(() => session.queue.count()).toBe(1);
  stopA.abort("not A");
  await expect.poll(async () => (await thread.getStream(c.streamId))?.status).toBe("completed");
  expect(await thread.getStream(a.streamId)).toMatchObject({ status: "cancelled", reason: "not A" });
  await expect(thread.getStream(b.streamId)).rejects.toMatchObject({ status: 404 });
});

test("explicit Session abort is separate from disconnect", async () => {
  const model = new MockModel([{ gate: new Promise<void>(() => { }), text: "never" }]);
  const host = await start({ controllers: [new Controller({ id: "main", agent: new Agent({ id: "worker", model }) })] }); server = host.server;
  const session = await new TessarClient({ baseURL: host.url }).getAgent("worker").sessions.create();
  await session.thread.create();
  await session.followUp("work");
  await expect.poll(() => model.calls.length).toBe(1);
  // An empty reason records the default, as in core.
  await session.abort({ reason: "" });
  await expect.poll(async () => (await session.state.get()).status).not.toBe("running");
  expect(await session.state.get()).toMatchObject({ status: "cancelled", reason: "Cancelled" });
  expect([await session.queue.count(), await session.queue.isEmpty()]).toEqual([0, true]);
  await expect(session.model.setEffort("unknown")).rejects.toBeInstanceOf(TessarClientError);
});

test("an Agent abort or a signal with an empty reason records the default reason, as in core", async () => {
  const hold = new Promise<void>(() => { });
  const model = new MockModel([{ text: "never", gate: hold }, { text: "never", gate: hold }]);
  const host = await start({ controllers: [new Controller({ id: "empty", agent: new Agent({ id: "empty-reason", model }) })] }); server = host.server;
  const agent = new TessarClient({ baseURL: host.url }).getAgent("empty-reason");
  const stream = await agent.stream("one");
  const iterator = stream[Symbol.asyncIterator]();
  await iterator.next();
  await expect.poll(() => model.calls.length).toBe(1);
  await agent.abort(stream.id!, { reason: "" });
  let final = (await iterator.next()).value as StateEvent;
  for (let next = await iterator.next(); !next.done; next = await iterator.next()) final = next.value;
  expect(final.payload.state).toMatchObject({ status: "cancelled", reason: "Cancelled" });
  const signal = new AbortController();
  const generating = agent.generate("two", { signal: signal.signal });
  await expect.poll(() => model.calls.length).toBe(2);
  signal.abort("");
  expect(await generating).toMatchObject({ status: "cancelled", reason: "Cancelled" });
});

test("aborting a call's signal cancels the server execution and the call ends with the cancelled outcome, as in core; leaving a loop only detaches", async () => {
  const hold = new Promise<void>(() => { });
  let release!: () => void;
  const gate = new Promise<void>(done => { release = done; });
  const failure = { error: Object.assign(new Error("429 Provider returned error"), { status: 429 }) };
  const model = new MockModel([{ text: "never", gate: hold }, { text: "never", gate: hold }, { text: "kept", gate }, failure, { text: "never", gate: hold }, { text: "never", gate: hold }]);
  const host = await start({ controllers: [new Controller({ id: "cancelling", agent: new Agent({ id: "cancel", model }) })] }); server = host.server;
  const generated: string[] = [];
  const client = new TessarClient({
    baseURL: host.url, fetch: async (url, init) => {
      if (String(url).endsWith("/generate")) generated.push(JSON.parse(String(init!.body)).options.id);
      return fetch(url, init);
    }
  });
  const agent = client.getAgent("cancel");

  const streaming = new AbortController();
  const stream = await agent.stream("one", { signal: streaming.signal });
  const iterator = stream[Symbol.asyncIterator]();
  expect((await iterator.next()).value).toMatchObject({ streamId: stream.id, threadId: stream.threadId });
  await expect.poll(() => model.calls.length).toBe(1);
  streaming.abort("left the page");
  let final = (await iterator.next()).value as StateEvent;
  for (let next = await iterator.next(); !next.done; next = await iterator.next()) final = next.value;
  expect(final.payload.state).toMatchObject({ status: "cancelled", reason: "left the page" });

  const generating = new AbortController();
  const result = agent.generate("two", { signal: generating.signal });
  await expect.poll(() => model.calls.length).toBe(2);
  generating.abort("changed my mind");
  expect(await result).toMatchObject({ status: "cancelled", reason: "changed my mind", streamId: generated[0] });

  const detached = await agent.stream("three");
  for await (const _event of detached) break;
  release();

  const failed = await agent.generate("four");
  expect(failed.status).toBe("failed");
  const recovering = new AbortController();
  const recovered = agent.generate({ recover: { threadId: failed.threadId, streamId: failed.streamId } }, { signal: recovering.signal });
  await expect.poll(() => model.calls.length).toBe(5);
  recovering.abort("stop recovering");
  expect(await recovered).toMatchObject({ status: "cancelled", reason: "stop recovering", streamId: failed.streamId });

  // Aborted before the server answers, even before it admits the execution: the stream still opens and ends cancelled.
  const early = new AbortController();
  const pending = agent.stream("six", { signal: early.signal });
  early.abort("too soon");
  const cancelled = await last(await pending);
  expect(cancelled.payload.state).toMatchObject({ status: "cancelled", reason: "too soon" });
  // The run was cancelled before any answer: the user's message is all it holds.
  expect(cancelled.payload.state.messages.map(message => message.role)).toEqual(["user"]);

  const session = await agent.sessions.create();
  const records = async () => {
    const streams = new Map<string, { status: string; reason: string | null }>();
    for (const thread of (await session.thread.list()).items)
      for (const record of (await session.thread.get(thread.id).listStreams()).items) streams.set(record.id, record);
    return streams;
  };
  await expect.poll(async () => (await records()).get(detached.id!)?.status).toBe("completed");
  const streams = await records();
  expect(streams.get(stream.id!)).toMatchObject({ status: "cancelled", reason: "left the page" });
  expect(streams.get(generated[0]!)).toMatchObject({ status: "cancelled", reason: "changed my mind" });
  expect(streams.get(failed.streamId)).toMatchObject({ status: "cancelled", reason: "stop recovering" });
  expect(streams.get(cancelled.streamId!)).toMatchObject({ status: "cancelled", reason: "too soon" });
});

test("aborting a generate resume's signal cancels the execution on the interrupt's stream", async () => {
  const ask = defineTool({ payloadSchema: z.json(), name: "ask", description: "Choose", inputSchema: z.object({}), responseSchema: z.string(), execute: (_, context) => context.suspend({ question: "Choose" }) });
  const call = { response: { message: MessageCodec.encode(new AssistantMessage([{ type: "tool-call", toolName: "ask", toolCallId: "call", arguments: {} }])) } };
  const model = new MockModel([call, { text: "never", gate: new Promise<void>(() => { }) }]);
  const host = await start({ controllers: [new Controller({ id: "resuming", agent: new Agent({ id: "ask", model, tools: { ask } }) })] }); server = host.server;
  const agent = new TessarClient({ baseURL: host.url }).getAgent("ask");
  const outcome = await agent.generate("ask");
  expect(outcome.status).toBe("suspended");
  const control = new AbortController();
  const resumed = agent.generate({ resume: { interrupt: outcome.interrupt!, value: "yes" } }, { signal: control.signal });
  await expect.poll(() => model.calls.length).toBe(2);
  control.abort("no longer needed");
  expect(await resumed).toMatchObject({ status: "cancelled", reason: "no longer needed", streamId: outcome.streamId });
  const session = await agent.sessions.create();
  expect(await session.thread.get(outcome.threadId).getStream(outcome.streamId)).toMatchObject({ status: "cancelled", reason: "no longer needed" });
});

test("a resume whose abort reaches the server before its request rejects with the signal's reason, standalone and under a Controller", async () => {
  const ask = defineTool({ payloadSchema: z.json(), name: "ask", description: "Choose", inputSchema: z.object({}), responseSchema: z.string(), execute: (_, context) => context.suspend({ question: "Choose" }) });
  const call = { response: { message: MessageCodec.encode(new AssistantMessage([{ type: "tool-call", toolName: "ask", toolCallId: "call", arguments: {} }])) } };
  for (const controlled of [false, true]) {
    const agent = new Agent({ id: "ask", model: new MockModel([call, call]), tools: { ask } });
    const host = await start(controlled ? { controllers: [new Controller({ id: "resuming", agent })] } : { agents: [agent] }); server = host.server;
    // The abort cancels the suspended stream first; the resume request then fails (404 standalone, 409 under a Controller).
    let aborted!: () => void;
    const client = new TessarClient({
      baseURL: host.url, fetch: async (url, init) => {
        if (String(init?.body).includes('"resume"')) await new Promise<void>(done => { aborted = done; });
        const response = await fetch(url, init);
        if (String(url).endsWith("/abort")) aborted();
        return response;
      }
    });
    const handle = client.getAgent("ask");
    for (const method of ["generate", "stream"] as const) {
      const outcome = await handle.generate("ask");
      expect(outcome.status).toBe("suspended");
      const control = new AbortController();
      const resumed = handle[method]({ resume: { interrupt: outcome.interrupt!, value: "yes" } }, { signal: control.signal });
      control.abort("no longer needed");
      await expect(resumed).rejects.toBe("no longer needed");
    }
    await server.shutdown(); server = undefined;
  }
});

test("a graph run is aborted from the client on the standalone host, and its node observes the abort", async () => {
  const store = new MemoryGraphStore();
  let observed: unknown;
  const graph = new Graph({ id: "waits", state: { v: lastValue(z.number().optional()) } })
    .node("a", (_state, ctx) => new Promise((_resolve, reject) => ctx.signal.addEventListener("abort", () => {
      observed = ctx.signal.reason;
      reject(ctx.signal.reason);
    })))
    .edge("a", END).start("a");
  const host = await new Tessar({ graphs: [{ graph, store }] }).listen(0, "127.0.0.1");
  server = host;
  const client = new TessarClient({ baseURL: host.url }).getGraph("waits");
  const events = await client.stream({});
  const iterator = events[Symbol.asyncIterator]();
  const first = (await iterator.next()).value;
  expect(first).toMatchObject({ type: "graph.started" });
  const run = client.runs.get((first as { runId: string }).runId);
  await run.abort({ reason: "user left" });
  expect(observed).toBe("user left");
  expect(await run.info()).toMatchObject({ status: "cancelled", reason: "user left", error: null });
  const rest = [];
  for (let next = await iterator.next(); !next.done; next = await iterator.next()) rest.push(next.value);
  expect(rest.at(-1)).toMatchObject({ type: "graph.end", outcome: { runId: run.id, status: "cancelled", reason: "user left", error: null } });
  expect(JSON.stringify(rest)).not.toContain("checkpoint");
  await expect(run.abort()).rejects.toMatchObject({ status: 409, remote: { code: "GraphRunConflict" } });
});

test("a graph runs, suspends and resumes through run and stream with options, and a signal cancels it", async () => {
  const approval = defineNodeInterruption({ id: "approve", version: 1, responseSchema: z.object({ ok: z.boolean() }), resolve: (answer) => ({ approved: answer.ok }) });
  const graph = new Graph({ id: "review", state: { approved: lastValue(z.boolean().optional()), log: append(z.string()) }, contextSchema: z.object({ tenant: z.string() }) })
    .node("ask", (_state, ctx) => ctx.suspend(approval))
    .node("done", async (state, ctx) => {
      // A slow tenant's run waits until it is aborted.
      if (ctx.context.tenant === "slow") await new Promise((_resolve, reject) => ctx.signal.addEventListener("abort", () => reject(ctx.signal.reason)));
      return { log: `${ctx.context.tenant}:${state.approved}` };
    })
    .edge("ask", "done").edge("done", END).interruption(approval).start("ask");
  const host = await start({ graphs: [{ graph, store: new MemoryGraphStore() }] }); server = host.server;
  const review = new TessarClient({ baseURL: host.url }).getGraph("review");

  const waiting = await review.run({}, { runId: "order-1", context: { tenant: "acme" } });
  expect(waiting).toMatchObject({ runId: "order-1", status: "suspended", interrupts: [{ id: expect.any(String) }] });
  expect(waiting).not.toHaveProperty("checkpoint");
  const done = await review.run({ resume: { runId: waiting.runId, answers: [{ interrupt: waiting.interrupts[0]!, value: { ok: true } }] } });
  expect(done).toMatchObject({ runId: "order-1", status: "completed", state: { approved: true, log: ["acme:true"] } });

  const events = await review.stream({}, { context: { tenant: "acme" } });
  const types = [];
  let suspended;
  for await (const event of events) { types.push(event.type); if (event.type === "graph.suspended") suspended = event.outcome; }
  expect(types).toEqual(["graph.started", "step.start", "graph.suspended"]);
  expect(suspended).toMatchObject({ runId: events.runId });
  const resumed = await review.stream({ resume: { runId: events.runId, answers: [{ interrupt: suspended!.interrupts[0]!, value: { ok: false } }] } });
  expect(resumed.runId).toBe(events.runId);
  let last;
  for await (const event of resumed) last = event;
  expect(last).toMatchObject({ type: "graph.end", outcome: { status: "completed", state: { log: ["acme:false"] } } });

  // The signal aborts the run on the server; the call resolves with its cancelled outcome.
  const slow = await review.run({}, { context: { tenant: "slow" } });
  const control = new AbortController();
  const cancelling = review.run({ resume: { runId: slow.runId, answers: [{ interrupt: slow.interrupts[0]!, value: { ok: true } }] } }, { signal: control.signal });
  await expect.poll(async () => (await review.runs.get(slow.runId).info()).status).toBe("running");
  control.abort("not needed");
  expect(await cancelling).toMatchObject({ runId: slow.runId, status: "cancelled", reason: "not needed", error: null });
  expect(await review.runs.get(slow.runId).info()).toMatchObject({ status: "cancelled" });
});

test("a graph call's signal cancels the run even when it aborts before the server reached the request", async () => {
  const approval = defineNodeInterruption({ id: "approve", version: 1, responseSchema: z.object({ ok: z.boolean() }), resolve: (answer) => ({ approved: answer.ok }) });
  const untilAborted = (signal: AbortSignal) => new Promise<never>((_resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason)));
  const graph = new Graph({ id: "held", state: { approved: lastValue(z.boolean().optional()), wait: lastValue(z.boolean().optional()) } })
    .node("ask", (state, ctx) => state.wait ? untilAborted(ctx.signal) : ctx.suspend(approval))
    .node("done", (_state, ctx) => untilAborted(ctx.signal))
    .edge("ask", "done").edge("done", END).interruption(approval).start("ask");
  // A slow authentication holds the next run request before the server parses it; its abort requests pass at once.
  let held: { arrived: () => void; release: Promise<void> } | undefined;
  const auth = {
    provider: {
      async authenticate(request: Request) {
        const hold = new URL(request.url).pathname.endsWith("/run") ? held : undefined;
        held = undefined;
        if (hold) { hold.arrived(); await hold.release; }
        return { id: "user" };
      }
    }
  };
  const host = await start({ graphs: [{ graph, store: new MemoryGraphStore() }], server: { auth } }); server = host.server;
  // Records the abort route's answers, so the test waits for the refusal the client retries past, and for the abort's
  // acceptance, which can arrive after the call resolved, instead of sleeping.
  const aborts: number[] = [];
  let expected: { status: number; seen: () => void } | undefined;
  const fetcher: typeof fetch = async (url, init) => {
    const response = await fetch(url, init);
    if (new URL(String(url)).pathname.endsWith("/abort")) {
      aborts.push(response.status);
      if (response.status === expected?.status) expected.seen();
    }
    return response;
  };
  // Bounded, so a missing answer fails at once and names what the abort route did answer.
  const answered = (status: number) => {
    const seen = new Promise<void>((resolve) => { expected = { status, seen: resolve }; });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error(`no ${status} from the abort route within ${ABORT_ANSWER_MS} ms; it answered ${JSON.stringify(aborts)}`)), ABORT_ANSWER_MS);
    });
    const answer = Promise.race([seen, late]).finally(() => clearTimeout(timer));
    // Awaited later: a timeout before then must not surface as an unhandled rejection.
    answer.catch(() => undefined);
    return answer;
  };
  const client = new TessarClient({ baseURL: host.url, fetch: fetcher }).getGraph("held");
  const hold = () => {
    const arrived = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    held = { arrived: arrived.resolve, release: release.promise };
    return { arrived: arrived.promise, release: release.resolve };
  };
  // A resume: its run is stored suspended, so the abort cancels it at once, as an Agent abort cancels a waiting
  // execution; the resume then has nothing to continue, and the call rejects with the signal's reason.
  const waiting = await client.run({});
  const resumeHold = hold();
  const control = new AbortController();
  const resumed = client.run({ resume: { runId: waiting.runId, answers: [{ interrupt: waiting.interrupts[0]!, value: { ok: true } }] } }, { signal: control.signal });
  await resumeHold.arrived;
  const resumeAccepted = answered(204);
  control.abort("not needed");
  await resumeAccepted;
  resumeHold.release();
  await expect(resumed).rejects.toBe("not needed");
  expect(aborts).toEqual([204]);
  aborts.length = 0;
  expect(await client.runs.get(waiting.runId).info()).toMatchObject({ status: "cancelled", reason: "not needed", error: null });

  // A new run: it is not stored yet, so the abort answers 404 until it is.
  const runHold = hold();
  const stopping = new AbortController();
  const started = client.run({ wait: true }, { signal: stopping.signal });
  await runHold.arrived;
  const missing = answered(404);
  stopping.abort("stop");
  await missing;
  const runAccepted = answered(204);
  runHold.release();
  const cancelled = await started;
  await runAccepted;
  expect(cancelled).toMatchObject({ status: "cancelled", reason: "stop", error: null });
  expect(aborts[0]).toBe(404);
  expect(aborts.at(-1)).toBe(204);
  expect(await client.runs.get(cancelled.runId).info()).toMatchObject({ status: "cancelled" });
});

test("generate resolves a run that fails with a Tessar error as failed data", async () => {
  // The provider failure case is in the first test; both resolve as failed outcomes.
  const model = { ref: { providerId: "test", modelId: "fixture" }, validate() { }, async *stream() { throw new TessarError("InvalidUsage", "bad usage"); } } as unknown as ModelAdapter;
  const host = await start({ agents: [new Agent({ id: "fails", model })] }); server = host.server;
  const result = await new TessarClient({ baseURL: host.url }).getAgent("fails").generate("hi");
  expect(result).toMatchObject({ status: "failed", error: { source: "tessar", code: "InvalidUsage" } });
});
