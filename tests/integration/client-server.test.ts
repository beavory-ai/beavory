import { afterEach, expect, test } from "vitest";
import { Agent, Controller, defineTool, AssistantMessage, MessageCodec, TessarError, type ModelAdapter } from "@tessar/core";
import { ScriptedProvider } from "@tessar/core/testing";
import { TessarClient, TessarClientError, type StateEvent, type StateStream } from "@tessar/client";
import { z } from "zod";
import { END, Graph, MemoryGraphStore, last as lastValue } from "@tessar/graph";
import { Tessar } from "@tessar/server";
import { start, startServer } from "../../packages/server/test/helpers.js";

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
  const model = new ScriptedProvider([{ text: "generated" }, { text: "streamed" }, { error: new Error("provider failed") }, { error: new Error("provider failed") }]);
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

test("client receives a complete large answer without a false slow-consumer failure", async () => {
  const agent = new Agent({ id: "large-answer", model: new ScriptedProvider([{ text: "x".repeat(4 * 1024 * 1024 + 1024) }]) });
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
  const model = new ScriptedProvider([{ text: "first" }, { text: "second" }]);
  const owned = new Agent({ id: "owned", model });
  const direct = new Agent({ id: "independent", model: new ScriptedProvider([]) });
  const host = await start({ agents: [direct], controllers: [new Controller({ id: "main", agent: owned })] }); server = host.server;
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
  const model = new ScriptedProvider([{ error: Object.assign(new Error("429 Provider returned error"), { status: 429 }) }, { text: "answer" }]);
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

test("disconnect and cancellation before iteration do not abort execution; viewers and selections stay independent", async () => {
  let release!: () => void;
  const gate = new Promise<void>(done => { release = done; });
  const model = new ScriptedProvider([{ text: "finished despite disconnect", gate }]);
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

test("independent Agent suspension/resume uses existing interrupt contract", async () => {
  const ask = defineTool({ name: "ask", description: "Choose", inputSchema: z.object({}), responseSchema: z.string(), execute: (_, context) => context.suspend({ question: "Choose" }) });
  const model = new ScriptedProvider([{ response: { message: MessageCodec.encode(new AssistantMessage([{ type: "tool-call", toolName: "ask", toolCallId: "call", arguments: {} }])) } }, { text: "resumed" }]);
  const host = await start({ agents: [new Agent({ id: "ask", model, tools: { ask } })] }); server = host.server;
  const agent = new TessarClient({ baseURL: host.url }).getAgent("ask");
  const suspended = await last(await agent.stream("ask"));
  expect(suspended.payload.state.status).toBe("suspended");
  const resumed = await last(await agent.resume({ threadId: suspended.threadId!, interruptId: suspended.payload.state.interrupt!.id, value: "yes" }));
  expect(resumed.payload.state.status).toBe("completed");
  expect(model.calls).toHaveLength(2);
});

test("explicit Session abort is separate from disconnect", async () => {
  const model = new ScriptedProvider([{ gate: new Promise<void>(() => { }), text: "never" }]);
  const host = await start({ controllers: [new Controller({ id: "main", agent: new Agent({ id: "worker", model }) })] }); server = host.server;
  const session = await new TessarClient({ baseURL: host.url }).getAgent("worker").sessions.create();
  await session.thread.create();
  await session.followUp("work");
  await expect.poll(() => model.calls.length).toBe(1);
  await session.abort({ reason: "stop" });
  await expect.poll(async () => (await session.state.get()).status).not.toBe("running");
  expect(await session.queue.info()).toEqual({ count: 0, isEmpty: true });
  await expect(session.model.setEffort("unknown")).rejects.toBeInstanceOf(TessarClientError);
});

test("a graph run is aborted from the client on the standalone host, and its node observes the abort", async () => {
  const store = new MemoryGraphStore();
  let observed: unknown;
  const graph = new Graph({ id: "waits", state: { v: lastValue<number>() } })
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
  expect(observed).toMatchObject({ code: "Cancelled", message: "user left" });
  expect(await run.info()).toMatchObject({ status: "cancelled", error: { code: "Cancelled" } });
  await expect(run.abort()).rejects.toMatchObject({ status: 409, remote: { code: "GraphRunConflict" } });
});

test("generate resolves a run that fails with a Tessar error as failed data", async () => {
  // The provider failure case is in the first test; both resolve as failed outcomes.
  const model = { ref: { providerId: "test", modelId: "fixture" }, validate() { }, async *stream() { throw new TessarError("InvalidUsage", "bad usage"); } } as unknown as ModelAdapter;
  const host = await start({ agents: [new Agent({ id: "fails", model })] }); server = host.server;
  const result = await new TessarClient({ baseURL: host.url }).getAgent("fails").generate("hi");
  expect(result).toMatchObject({ status: "failed", error: { source: "tessar", code: "InvalidUsage" } });
});
