import { expect, test, vi } from "vitest";
import { BeavoryClient } from "../src/index.js";

const state = { status: "idle", messages: [], currentMessage: null, tools: [], interrupt: null, queuedInputs: 0, error: null };
const event = { type: "state.changed", timestamp: "2026-11-06T00:00:00Z", payload: { state }, agentId: "Việt Nam" };
const frame = `event: state.changed\ndata: ${JSON.stringify(event)}\n\n`;
function clientFor(response: Response) {
  return new BeavoryClient({ baseURL: "http://test", fetch: vi.fn<typeof fetch>().mockResolvedValue(response) });
}
function bytes(text: string) {
  return new ReadableStream<Uint8Array>({ start(c) { for (const byte of new TextEncoder().encode(text)) c.enqueue(Uint8Array.of(byte)); c.close(); } });
}

test.each(["\n", "\r\n", "\r"])("parses fragmented UTF-8 and %j line endings with multiline data", async ending => {
  const text = ': comment\nevent: other\ndata: ignored\n\nevent: state.changed\ndata: {\ndata: ' + JSON.stringify(event).slice(1) + '\n\n' + frame + 'data: incomplete';
  const client = clientFor(new Response(bytes(text.replaceAll("\n", ending)), { headers: { "content-type": "text/event-stream; charset=utf-8" } }));
  const stream = await client.getAgent("a").stream("hello");
  const events = [];
  for await (const value of stream) events.push(value);
  expect(events).toEqual([event, event]);
});

test("ignores the server's keep-alive comments between events", async () => {
  const keepAlive = ": keep-alive\n\n";
  const client = clientFor(new Response(bytes(keepAlive + frame + keepAlive + keepAlive + frame + keepAlive), { headers: { "content-type": "text/event-stream" } }));
  const events = [];
  for await (const value of await client.getAgent("a").stream("hello")) events.push(value);
  expect(events).toEqual([event, event]);
});

test("parses whole frames in one chunk and a CRLF split across chunks, even with an empty chunk between", async () => {
  const crlf = frame.replaceAll("\n", "\r\n");
  const chunks = [crlf + crlf.slice(0, -1), "", "\n" + crlf.slice(0, 7), crlf.slice(7)];
  const body = new ReadableStream<Uint8Array>({ start(c) { for (const chunk of chunks) c.enqueue(new TextEncoder().encode(chunk)); c.close(); } });
  const stream = await clientFor(new Response(body, { headers: { "content-type": "text/event-stream" } })).getAgent("a").stream("hello");
  const events = [];
  for await (const value of stream) events.push(value);
  expect(events).toEqual([event, event, event]);
});

test("all streaming endpoints are eager and use JSON input without serializing signal", async () => {
  const fetcher = vi.fn<typeof fetch>().mockImplementation(async () => new Response(bytes(frame), { headers: { "content-type": "text/event-stream" } }));
  const client = new BeavoryClient({ baseURL: "http://test", headers: { authorization: "token" }, credentials: "include", fetch: fetcher });
  const signal = new AbortController().signal;
  const streams = [
    await client.getAgent("a").stream("hello", { signal }),
    await client.getAgent("a").stream({ resume: { interrupt: { id: "i", threadId: "t" }, value: true } }, { signal }),
    await client.getAgent("a").sessions.get("s").state.stream({ signal }),
  ];
  expect(fetcher).toHaveBeenCalledTimes(3);
  expect(fetcher.mock.calls.map(([url]) => String(url))).toEqual(["http://test/api/agents/a/stream", "http://test/api/agents/a/stream", "http://test/api/agents/a/sessions/s/state/stream"]);
  const [first, second] = fetcher.mock.calls.map(([, init]) => init!.body && JSON.parse(String(init!.body)).callId);
  expect(fetcher.mock.calls.map(([, init]) => init!.body)).toEqual([`{"input":"hello","options":{},"callId":"${first}"}`, `{"resume":{"interrupt":{"id":"i","threadId":"t"},"value":true},"options":{},"callId":"${second}"}`, undefined]);
  expect(fetcher.mock.calls[0]![1]).toMatchObject({ credentials: "include" });
  expect(fetcher.mock.calls[2]![1]).toMatchObject({ signal });
  expect(new Headers(fetcher.mock.calls[0]![1]!.headers).get("authorization")).toBe("token");
  for (const stream of streams) for await (const value of stream) expect(value).toEqual(event);
});

test.each([
  new Response("oops", { headers: { "content-type": "text/plain" } }),
  new Response(null, { headers: { "content-type": "text/event-stream" } }),
  new Response(bytes('event: state.changed\ndata: not json\n\n'), { headers: { "content-type": "text/event-stream" } }),
  new Response(bytes('event: state.changed\ndata: {"payload":{}}\n\n'), { headers: { "content-type": "text/event-stream" } }),
])("rejects invalid SSE protocol", async response => {
  await expect((async () => { for await (const _ of await clientFor(response).getAgent("a").stream("hi")) { /* drain */ } })()).rejects.toMatchObject({ code: "InvalidResponse" });
});

test("break cancels/releases the reader and a stream cannot be consumed twice", async () => {
  const cancel = vi.fn();
  const body = new ReadableStream<Uint8Array>({ start(c) { c.enqueue(new TextEncoder().encode(frame)); }, cancel });
  const stream = await clientFor(new Response(body, { headers: { "content-type": "text/event-stream" } })).getAgent("a").stream("hi");
  for await (const _ of stream) break;
  expect(cancel).toHaveBeenCalledTimes(1);
  expect(body.locked).toBe(false);
  expect(() => stream[Symbol.asyncIterator]()).toThrowError(expect.objectContaining({ code: "ConsumerAlreadyAttached" }));
});

/** Answers the stream request with `response` and the abort route with `abort` (204 by default), recording each request in order. */
function abortable(response: Response, abort: () => Response = () => new Response(null, { status: 204 })) {
  const order: string[] = [];
  const fetcher = vi.fn<typeof fetch>().mockImplementation(async url => {
    order.push(new URL(String(url)).pathname);
    return order.length === 1 ? response : abort();
  });
  return { order, fetcher, client: new BeavoryClient({ baseURL: "http://test", fetch: fetcher }) };
}
const cancelledFrame = `event: state.changed\ndata: ${JSON.stringify({ ...event, payload: { state: { ...state, status: "cancelled" } } })}\n\n`;

test("aborting the signal of an open stream aborts the execution and keeps reading until the cancelled state", async () => {
  let server!: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({ start(c) { server = c; c.enqueue(new TextEncoder().encode(frame)); } });
  const abort = new AbortController();
  const { order, client } = abortable(new Response(body, { headers: { "content-type": "text/event-stream", "beavory-stream-id": "s1", "beavory-thread-id": "t1" } }), () => {
    // Like the server: the run ends cancelled and its stream closes.
    server.enqueue(new TextEncoder().encode(cancelledFrame));
    server.close();
    return new Response(null, { status: 204 });
  });
  const stream = await client.getAgent("a").stream("hi", { signal: abort.signal, id: "s1" });
  const statuses = [];
  for await (const value of stream) {
    statuses.push(value.payload.state.status);
    if (statuses.length === 1) abort.abort(new DOMException("Stop", "AbortError"));
  }
  expect(statuses).toEqual(["idle", "cancelled"]);
  expect(order).toEqual(["/api/agents/a/stream", expect.stringMatching(/^\/api\/agents\/a\/calls\/[^/]+\/abort$/)]);
});

test("a stream whose abort the server refuses releases the body and rejects with the reason", async () => {
  const cancel = vi.fn();
  const body = new ReadableStream<Uint8Array>({ cancel });
  const abort = new AbortController();
  const { order, client } = abortable(new Response(body, { headers: { "content-type": "text/event-stream", "beavory-stream-id": "s1" } }),
    () => Response.json({ error: { source: "beavory", name: "BeavoryError", code: "Forbidden", message: "no", retryable: false } }, { status: 403 }));
  const stream = await client.getAgent("a").stream("hi", { signal: abort.signal, id: "s1" });
  const reason = new DOMException("Stop", "AbortError");
  abort.abort(reason);
  await vi.waitFor(() => expect(body.locked).toBe(false));
  expect(cancel).toHaveBeenCalledTimes(1);
  expect(order).toEqual(["/api/agents/a/stream", expect.stringMatching(/^\/api\/agents\/a\/calls\/[^/]+\/abort$/)]);
  await expect(stream[Symbol.asyncIterator]().next()).rejects.toBe(reason);
});

test("abort() on a stream without a stream id throws InvalidState and keeps it open; a malformed id header releases the body", async () => {
  const stream = await clientFor(new Response(bytes(frame), { headers: { "content-type": "text/event-stream" } })).getAgent("a").stream("hi");
  await expect(stream.abort()).rejects.toMatchObject({ name: "BeavoryClientError", code: "InvalidState" });
  const events = [];
  for await (const value of stream) events.push(value);
  expect(events).toEqual([event]);
  const cancel = vi.fn();
  const body = new ReadableStream<Uint8Array>({ cancel });
  await expect(clientFor(new Response(body, { headers: { "content-type": "text/event-stream", "beavory-stream-id": "%E0%A4%A" } })).getAgent("a").stream("hi"))
    .rejects.toMatchObject({ code: "InvalidResponse" });
  expect(cancel).toHaveBeenCalledTimes(1);
});

test("a state stream exposes its ids from the headers and abort() aborts the execution, then closes the stream", async () => {
  const cancel = vi.fn();
  const body = new ReadableStream<Uint8Array>({ start(c) { c.enqueue(new TextEncoder().encode(frame)); }, cancel });
  const { order, fetcher, client } = abortable(new Response(body, {
    headers: {
      "content-type": "text/event-stream", "beavory-stream-id": encodeURIComponent("Việt Nam"), "beavory-thread-id": "t1",
    }
  }));
  const stream = await client.getAgent("a").stream("hi", { scope: { team: "a" } });
  expect([stream.id, stream.threadId]).toEqual(["Việt Nam", "t1"]);
  const iterator = stream[Symbol.asyncIterator]();
  expect((await iterator.next()).value).toEqual(event);
  await stream.abort("done");
  expect(order).toEqual(["/api/agents/a/stream", "/api/agents/a/streams/Vi%E1%BB%87t%20Nam/abort"]);
  expect(JSON.parse(String(fetcher.mock.calls[1]![1]!.body))).toEqual({ reason: "done", scope: { team: "a" } });
  expect(cancel).toHaveBeenCalledTimes(1);
  expect((await iterator.next()).done).toBe(true);

  const session = abortable(new Response(bytes(frame), { headers: { "content-type": "text/event-stream", "beavory-thread-id": "t2" } }));
  const state = await session.client.getAgent("a").sessions.get("s").state.stream();
  expect([state.id, state.threadId]).toEqual([null, "t2"]);
  await state.abort("stop");
  expect(session.order).toEqual(["/api/agents/a/sessions/s/state/stream", "/api/agents/a/sessions/s/abort"]);
  expect(JSON.parse(String(session.fetcher.mock.calls[1]![1]!.body))).toEqual({ reason: "stop" });
  const bare = await clientFor(new Response(bytes(frame), { headers: { "content-type": "text/event-stream" } })).getAgent("a").stream("hi");
  expect([bare.id, bare.threadId]).toEqual([null, null]);
});

test("reader failures keep their native identity", async () => {
  const failure = new TypeError("network interrupted");
  const body = new ReadableStream<Uint8Array>({ start(c) { c.error(failure); } });
  const stream = await clientFor(new Response(body, { headers: { "content-type": "text/event-stream" } })).getAgent("a").stream("hi");
  await expect(stream[Symbol.asyncIterator]().next()).rejects.toBe(failure);
});

test("oversized SSE data and partial lines reject and release the reader", async () => {
  for (const ending of ["\n", ""]) {
    const cancel = vi.fn();
    const chunk = new TextEncoder().encode("data: " + "\u20ac".repeat(1024 * 1024) + ending);
    let reads = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(c) { if (++reads <= 80) c.enqueue(chunk); else c.close(); },
      cancel,
    }, { highWaterMark: 0 });
    const stream = await clientFor(new Response(body, { headers: { "content-type": "text/event-stream" } })).getAgent("a").stream("hi");
    await expect(stream[Symbol.asyncIterator]().next()).rejects.toMatchObject({ code: "InvalidResponse" });
    expect(reads).toBeLessThan(70);
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(body.locked).toBe(false);
  }
});

const graphEvents = [
  { type: "graph.started", graphId: "g", runId: "r", startedAt: "2026-01-01T00:00:00.000Z" },
  { type: "step.start", step: 0, nodes: ["a"] },
  { type: "node.progress", step: 0, node: "a", progress: { note: "hi" } },
  { type: "node.end", step: 0, node: "a", update: { log: "a" } },
  { type: "step.end", step: 0, state: { log: ["a"] } },
  {
    type: "graph.end",
    outcome: { graphId: "g", runId: "r", status: "completed", reason: null, state: { log: ["a"] }, interrupts: [], error: null, startedAt: "2026-01-01T00:00:00.000Z", endedAt: "2026-01-01T00:00:01.000Z" },
  },
];
const graphFrames = (events: { type: string }[], name = (event: { type: string }) => event.type) =>
  events.map((event, index) => `event: ${name(event)}\ndata: ${JSON.stringify(event)}\nid: ${index + 1}\n\n`).join("");
/** A graph stream response, which names its run in the `beavory-run-id` header. */
const graphResponse = (text: string, runId: string | null = "r") =>
  new Response(bytes(text), { headers: { "content-type": "text/event-stream", ...(runId === null ? {} : { "beavory-run-id": runId }) } });

test("graph event streams yield every event in order and name their run from the header", async () => {
  const fetcher = vi.fn<typeof fetch>().mockResolvedValue(graphResponse(graphFrames(graphEvents), encodeURIComponent("заказ 1")));
  const client = new BeavoryClient({ baseURL: "http://test", fetch: fetcher });
  const events = [];
  const stream = await client.getGraph("g").stream({ text: "hi" });
  expect(stream.runId).toBe("заказ 1");
  for await (const value of stream) events.push(value);
  expect(events).toEqual(graphEvents);
  const [url, init] = fetcher.mock.calls[0]!;
  expect(String(url)).toBe("http://test/api/graphs/g/stream");
  expect(JSON.parse(String(init!.body))).toEqual({ input: { text: "hi" }, options: { runId: expect.stringMatching(/^[0-9a-f-]{36}$/) } });
  fetcher.mockResolvedValue(graphResponse(graphFrames(graphEvents)));
  const resumed = [];
  const interrupt = { id: "0:a", node: "a", definitionId: "d", definitionVersion: 1, payload: null, responseJsonSchema: {} };
  for await (const value of await client.getGraph("g").stream({ resume: { runId: "r", answers: [{ interrupt, value: true }] } })) resumed.push(value);
  expect(resumed).toHaveLength(graphEvents.length);
  expect(String(fetcher.mock.calls[1]![0])).toBe("http://test/api/graphs/g/stream");
  expect(JSON.parse(String(fetcher.mock.calls[1]![1]!.body))).toEqual({ resume: { runId: "r", answers: [{ interrupt: { id: "0:a" }, value: true }] }, options: {} });
});

test("a graph stream without its run id header names the run the call sent; a malformed header is rejected", async () => {
  const fetcher = vi.fn<typeof fetch>().mockResolvedValue(graphResponse(graphFrames(graphEvents), null));
  const stream = await new BeavoryClient({ baseURL: "http://test", fetch: fetcher }).getGraph("g").stream({});
  expect(stream.runId).toBe(JSON.parse(String(fetcher.mock.calls[0]![1]!.body)).options.runId);
  const malformed = graphResponse(graphFrames(graphEvents), "%E0%A4%A");
  const cancel = vi.spyOn(malformed.body!, "cancel");
  await expect(clientFor(malformed).getGraph("g").stream({})).rejects.toMatchObject({ code: "InvalidResponse" });
  expect(cancel).toHaveBeenCalled();
});

test("a graph event with a mismatched or unknown type, or an outcome of the wrong status, is rejected", async () => {
  const suspendedAsEnd = { ...graphEvents.at(-1)!, outcome: { ...(graphEvents.at(-1) as { outcome: object }).outcome, status: "suspended" } };
  const withoutReason = { ...graphEvents.at(-1)!, outcome: { ...(graphEvents.at(-1) as { outcome: object }).outcome, reason: undefined } };
  for (const text of [graphFrames(graphEvents.slice(0, 1), () => "step.start"), graphFrames([{ type: "made.up" }]), graphFrames([suspendedAsEnd]), graphFrames([withoutReason])]) {
    const client = clientFor(graphResponse(text));
    const stream = await client.getGraph("g").stream({});
    await expect((async () => { for await (const _value of stream); })()).rejects.toMatchObject({ code: "InvalidResponse" });
  }
});

test("a stopped graph.end is accepted, with its reason", async () => {
  const stopped = { ...graphEvents.at(-1)!, outcome: { ...(graphEvents.at(-1) as { outcome: object }).outcome, status: "stopped", reason: "GraphStepLimit" } };
  const events = [];
  for await (const value of await clientFor(graphResponse(graphFrames([stopped]))).getGraph("g").stream({})) events.push(value);
  expect(events).toEqual([stopped]);
});

test.each([
  ["run ID", { type: "graph.started", graphId: "g", startedAt: "2026-01-01T00:00:00.000Z" }],
  ["start time", { type: "graph.started", graphId: "g", runId: "r" }],
])("a graph.started event must include its %s", async (_field, malformed) => {
  const text = graphFrames([malformed]);
  const client = clientFor(graphResponse(text));
  const stream = await client.getGraph("g").stream({});
  await expect(stream[Symbol.asyncIterator]().next()).rejects.toMatchObject({ code: "InvalidResponse" });
});
