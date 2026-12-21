import { expect, test, vi, expectTypeOf } from "vitest";
import { TessarClient } from "../src/index.js";
import type { ExecutionOptions, ExecutionOptionsFor, SessionOptions, AgentInfo, Serialized, ThreadClient, AgentClient, SessionClient } from "../src/index.js";
import type { ModelRef } from "@tessar/core";

test("handles are local and all runtime methods map to the existing routes", async () => {
  const fetcher = vi.fn<typeof fetch>().mockImplementation(async () => Response.json({ id: "created", items: [], nextCursor: "next" }));
  const client = new TessarClient({ baseURL: "http://test", fetch: fetcher });
  const agent = client.getAgent("a");
  const session = agent.sessions.get("s");
  const thread = session.thread.get("t");
  expect(fetcher).not.toHaveBeenCalled();
  const A = "/api/agents/a", S = A + "/sessions/s", T = S + "/threads/t";
  const cases: [() => Promise<unknown>, string, string, unknown?][] = [
    [() => client.listAgents(), "GET", "/api/agents"],
    [() => agent.info(), "GET", A], [() => agent.listTools(), "GET", A + "/tools"],
    [() => agent.generate("hi", { model: "m" }), "POST", A + "/generate", { input: "hi", options: { model: "m" } }],
    [() => agent.generate("hi", { outputJsonSchema: { type: "object" } }), "POST", A + "/generate", { input: "hi", options: { outputJsonSchema: { type: "object" } } }],
    [() => agent.generate({ resume: { interrupt: { id: "i", threadId: "t", payload: { q: 1 } } as never, value: true } }, { limits: { maxTurns: 2 } }), "POST", A + "/generate",
      { resume: { interrupt: { id: "i", threadId: "t" }, value: true }, options: { limits: { maxTurns: 2 } } }],
    [() => agent.generate({ recover: { threadId: "t", streamId: "run" } }, { scope: { team: "a" } }), "POST", A + "/generate",
      { recover: { threadId: "t", streamId: "run" }, options: { scope: { team: "a" } } }],
    [() => agent.sendSignal({ threadId: "t", content: "hey" }), "POST", A + "/signals", { threadId: "t", content: "hey" }],
    [() => agent.sendSignal({ streamId: "run", scope: { team: "a" }, content: "hey" }), "POST", A + "/signals", { streamId: "run", scope: { team: "a" }, content: "hey" }],
    [() => agent.abort("run", { reason: "stop" }), "POST", A + "/streams/run/abort", { reason: "stop" }],
    [() => agent.abort("run", { scope: { team: "a" } }), "POST", A + "/streams/run/abort", { scope: { team: "a" } }],
    [() => agent.sessions.create({ id: "new" }), "POST", A + "/sessions", { id: "new" }],
    [() => agent.sessions.list({ limit: 2 }), "GET", A + "/sessions?limit=2"],
    [() => agent.records.append({ namespace: "notes", data: { a: 1 } }), "POST", A + "/records/notes", { data: { a: 1 } }],
    [() => agent.records.get("notes", "r"), "GET", A + "/records/notes/r"],
    [() => agent.records.list({ namespace: "notes", limit: 2 }), "GET", A + "/records/notes?limit=2"],
    [() => session.info(), "GET", S], [() => session.dispose(), "POST", S + "/dispose", {}],
    [() => session.followUp("hi"), "POST", S + "/follow-up", { input: "hi", options: {} }],
    [() => session.followUp("hi", { context: { a: 1 }, model: "m" }), "POST", S + "/follow-up", { input: "hi", options: { context: { a: 1 }, model: "m" } }],
    [() => session.followUp("hi", { outputJsonSchema: { type: "object" } }), "POST", S + "/follow-up", { input: "hi", options: { outputJsonSchema: { type: "object" } } }],
    [() => session.resume({ interrupt: { id: "i", threadId: "t" } as { id: string }, value: true }, { modelOptions: { temperature: 0 } }), "POST", S + "/resume",
      { interrupt: { id: "i" }, value: true, options: { modelOptions: { temperature: 0 } } }],
    [() => session.recover({ streamId: "run" }, { limits: { maxTurns: 1 } }), "POST", S + "/recover", { streamId: "run", options: { limits: { maxTurns: 1 } } }],
    [() => session.sendSignal({ content: "note", persist: true }), "POST", S + "/signals", { content: "note", persist: true }],
    [() => session.abort(), "POST", S + "/abort", {}],
    [() => session.queue.count(), "GET", S + "/queue"], [() => session.queue.isEmpty(), "GET", S + "/queue"],
    [() => session.model.info(), "GET", S + "/model"], [() => session.model.list(), "GET", S + "/models"],
    [() => session.model.switch("m", { modelOptions: { temperature: 0 } }), "PUT", S + "/model", { model: "m", modelOptions: { temperature: 0 } }],
    [() => session.model.switch({ providerId: "p", modelId: "m" }), "PUT", S + "/model", { model: { providerId: "p", modelId: "m" } }],
    [() => session.model.setEffort("low"), "PUT", S + "/model/effort", { level: "low" }],
    [() => session.state.get(), "GET", S + "/state"],
    [() => session.thread.create({ title: "chat" }), "POST", S + "/threads", { title: "chat" }],
    [() => session.thread.list(), "GET", S + "/threads"],
    [() => session.thread.switch("t"), "PUT", S + "/thread", { threadId: "t" }],
    [() => session.thread.rename("title", { threadId: "t" }), "PATCH", T, { title: "title" }],
    [() => session.thread.fork({ threadId: "t", id: "f" }), "POST", T + "/fork", { id: "f" }],
    [() => session.thread.delete({ threadId: "t" }), "DELETE", T],
    [() => session.thread.purge({ threadId: "t" }), "DELETE", T + "?permanent=true"],
    [() => thread.info(), "GET", T], [() => thread.snapshot(), "GET", T + "/snapshot"],
    [() => thread.getHistory({ atCheckpointId: "cp" }), "GET", T + "/history?atCheckpointId=cp"],
    [() => thread.listCheckpoints(), "GET", T + "/checkpoints"],
    [() => thread.getCheckpoint("cp"), "GET", T + "/checkpoints/cp"],
    [() => thread.getStream("run"), "GET", T + "/streams/run"],
    [() => thread.getInterrupt("i"), "GET", T + "/interrupts/i"],
    [() => thread.listStreams({ status: "failed", cursor: "next" }), "GET", T + "/streams?status=failed&cursor=next"],
    [() => thread.listTurns(), "GET", T + "/turns"],
    [() => thread.listModelAttempts(), "GET", T + "/model-attempts"],
    [() => thread.listToolExecutions(), "GET", T + "/tool-executions"],
    [() => thread.listInterrupts(), "GET", T + "/interrupts"],
  ];
  for (const [call, method, path, body] of cases) {
    fetcher.mockClear();
    const result = await call();
    expect(fetcher, path).toHaveBeenCalledTimes(1);
    const [url, init] = fetcher.mock.calls[0]!;
    expect(String(url), path).toBe("http://test" + path);
    expect(init!.method, path).toBe(method);
    expect(init!.body === undefined ? undefined : JSON.parse(String(init!.body)), path).toEqual(body);
    if (result && typeof result === "object" && "nextCursor" in result) expect(result.nextCursor).toBe("next");
  }
  expect((await agent.sessions.create()).id).toBe("created");
  expect((await session.thread.create()).id).toBe("created");
  expect((await session.thread.switch("t")).id).toBe("created");
});

test("graph handles are local and map to the graph routes", async () => {
  const fetcher = vi.fn<typeof fetch>().mockImplementation(async () => Response.json({ runId: "r", items: [], nextCursor: "next" }));
  const client = new TessarClient({ baseURL: "http://test", fetch: fetcher });
  const graph = client.getGraph("g");
  const run = graph.runs.get("r");
  expect(fetcher).not.toHaveBeenCalled();
  expect([graph.id, run.id]).toEqual(["g", "r"]);
  const G = "/api/graphs/g", R = G + "/runs/r";
  const cases: [() => Promise<unknown>, string, string, unknown?][] = [
    [() => client.listGraphs(), "GET", "/api/graphs"],
    [() => graph.info(), "GET", G],
    [() => graph.run({ text: "hi" }, { scope: { project: "p" } }), "POST", G + "/run", { input: { text: "hi" }, scope: { project: "p" } }],
    [() => graph.runs.list({ status: "suspended", limit: 2 }), "GET", G + "/runs?status=suspended&limit=2"],
    [() => run.info(), "GET", R],
    [() => run.steps({ limit: 2, cursor: "next" }), "GET", R + "/steps?limit=2&cursor=next"],
    // The mocked JSON answer is not SSE; only the request matters here.
    [() => graph.stream({}, { runId: "order-42", maxSteps: 5 }).catch(() => undefined), "POST", G + "/stream", { input: {}, runId: "order-42", maxSteps: 5 }],
    [() => graph.run({}, { runId: "order-42", maxSteps: 5 }), "POST", G + "/run", { input: {}, runId: "order-42", maxSteps: 5 }],
    [() => run.resume({ "0:a": 1 }), "POST", R + "/resume", { answers: { "0:a": 1 } }],
    [() => run.resume({ "0:a": 1 }, { maxSteps: 5 }), "POST", R + "/resume", { answers: { "0:a": 1 }, maxSteps: 5 }],
    [() => run.resumeStream({ "0:a": 1 }, { maxSteps: 5 }).catch(() => undefined), "POST", R + "/resume/stream", { answers: { "0:a": 1 }, maxSteps: 5 }],
    [() => run.delete(), "DELETE", R],
  ];
  for (const [call, method, path, body] of cases) {
    fetcher.mockClear();
    await call();
    const [url, init] = fetcher.mock.calls[0]!;
    expect(String(url), path).toBe("http://test" + path);
    expect(init!.method, path).toBe(method);
    expect(init!.body === undefined ? undefined : JSON.parse(String(init!.body)), path).toEqual(body);
  }
});

test("request cancellation is never serialized into execution/domain bodies; a new input with a signal gets an id", async () => {
  const fetcher = vi.fn<typeof fetch>().mockImplementation(async () => Response.json({}));
  const agent = new TessarClient({ baseURL: "http://test", fetch: fetcher }).getAgent("a");
  const signal = new AbortController().signal;
  await agent.generate("hi", { signal });
  const { id } = JSON.parse(String(fetcher.mock.calls[0]![1]!.body)).options;
  expect(id).toMatch(/^[0-9a-f-]{36}$/);
  expect(fetcher.mock.calls[0]![1]!.body).toBe(`{"input":"hi","options":{"id":"${id}"}}`);
  expect(fetcher.mock.calls[0]![1]!.signal).toBeInstanceOf(AbortSignal);
  await agent.generate("hi", { signal, id: "mine" });
  expect(fetcher.mock.calls[1]![1]!.body).toBe('{"input":"hi","options":{"id":"mine"}}');
  await agent.generate("hi");
  expect(fetcher.mock.calls[2]![1]!.body).toBe('{"input":"hi","options":{}}');
});

test("queue count and isEmpty read the queue route", async () => {
  const fetcher = vi.fn<typeof fetch>().mockImplementation(async () => Response.json({ count: 2, isEmpty: false }));
  const queue = new TessarClient({ baseURL: "http://test", fetch: fetcher }).getAgent("a").sessions.get("s").queue;
  expect(await queue.count()).toBe(2);
  expect(await queue.isEmpty()).toBe(false);
  expect(fetcher.mock.calls.map(([url]) => String(url))).toEqual(["http://test/api/agents/a/sessions/s/queue", "http://test/api/agents/a/sessions/s/queue"]);
});

/** Answers the abort route with `aborts` in order (204 once they run out) and holds every other request until its signal aborts. */
function cancellable(aborts: Response[] = []) {
  const order: string[] = [];
  const fetcher = vi.fn<typeof fetch>().mockImplementation(async (url, init) => {
    const path = new URL(String(url)).pathname;
    order.push(path);
    if (path.endsWith("/abort")) return aborts.shift() ?? new Response(null, { status: 204 });
    return new Promise<Response>((_resolve, reject) => init!.signal!.addEventListener("abort", () => {
      order.push("closed " + path);
      reject(init!.signal!.reason);
    }));
  });
  return { order, fetcher, agent: new TessarClient({ baseURL: "http://test", fetch: fetcher }).getAgent("a") };
}

test("aborting a call's signal calls the abort route with the call's stream id, then closes the request, then rejects with the reason", async () => {
  const notAdmitted = () => Response.json({ error: { source: "tessar", name: "TessarError", code: "StreamNotFound", message: "Stream not found", retryable: false } }, { status: 404 });
  const { order, fetcher, agent } = cancellable([notAdmitted()]);
  const control = new AbortController();
  const generating = agent.generate("hi", { signal: control.signal, scope: { team: "a" } });
  control.abort("user left");
  await expect(generating).rejects.toBe("user left");
  const { id } = JSON.parse(String(fetcher.mock.calls[0]![1]!.body)).options;
  // An execution the server has not admitted yet answers 404; the client retries until it is.
  expect(order).toEqual(["/api/agents/a/generate", `/api/agents/a/streams/${id}/abort`, `/api/agents/a/streams/${id}/abort`, "closed /api/agents/a/generate"]);
  expect(JSON.parse(String(fetcher.mock.calls[2]![1]!.body))).toEqual({ reason: "user left", scope: { team: "a" } });

  const recover = cancellable();
  const recovering = new AbortController();
  const recovered = recover.agent.stream({ recover: { threadId: "t", streamId: "failed" } }, { signal: recovering.signal });
  const reason = new DOMException("Stop", "AbortError");
  recovering.abort(reason);
  await expect(recovered).rejects.toBe(reason);
  expect(recover.order).toEqual(["/api/agents/a/stream", "/api/agents/a/streams/failed/abort", "closed /api/agents/a/stream"]);
  expect(JSON.parse(String(recover.fetcher.mock.calls[1]![1]!.body))).toEqual({});

  const resume = cancellable();
  const resuming = new AbortController();
  const interrupt = { id: "i", threadId: "t", streamId: "suspended" };
  const resumed = resume.agent.generate({ resume: { interrupt, value: true } }, { signal: resuming.signal });
  resuming.abort("stop");
  await expect(resumed).rejects.toBe("stop");
  expect(resume.order).toEqual(["/api/agents/a/generate", "/api/agents/a/streams/suspended/abort", "closed /api/agents/a/generate"]);
  expect(JSON.parse(String(resume.fetcher.mock.calls[0]![1]!.body))).toEqual({ resume: { interrupt: { id: "i", threadId: "t" }, value: true }, options: {} });

  // Without the interrupt's streamId, generate has no stream id before its response: it only closes the request.
  const unnamed = cancellable();
  const leaving = new AbortController();
  const left = unnamed.agent.generate({ resume: { interrupt: { id: "i", threadId: "t" }, value: true } }, { signal: leaving.signal });
  leaving.abort("stop");
  await expect(left).rejects.toBe("stop");
  expect(unnamed.order).toEqual(["/api/agents/a/generate", "closed /api/agents/a/generate"]);

  const early = cancellable();
  const aborted = new AbortController();
  aborted.abort("already");
  await expect(early.agent.generate("hi", { signal: aborted.signal })).rejects.toBe("already");
  expect(early.fetcher).not.toHaveBeenCalled();
});

test("an Agent call with both resume and recover is rejected before any request, as in core", async () => {
  const fetcher = vi.fn<typeof fetch>();
  const agent = new TessarClient({ baseURL: "http://test", fetch: fetcher }).getAgent("a");
  const both = { resume: { interrupt: { id: "i", threadId: "t" }, value: 1 }, recover: { threadId: "t", streamId: "s" } } as never;
  for (const call of [() => agent.generate(both), () => agent.stream(both)])
    await expect(call()).rejects.toMatchObject({ name: "TessarClientError", code: "InvalidConfiguration", message: "Choose resume or recover" });
  expect(fetcher).not.toHaveBeenCalled();
});

test("call types follow core: continuations take no id and Sessions own id and scope", () => {
  type Resume = { resume: { interrupt: { id: string; threadId: string }; value: true } };
  type Recover = { recover: { threadId: string; streamId: string } };
  expectTypeOf<ExecutionOptionsFor<"hi">>().toHaveProperty("id");
  expectTypeOf<keyof ExecutionOptionsFor<Resume>>().toEqualTypeOf<Exclude<keyof ExecutionOptions, "id">>();
  expectTypeOf<keyof ExecutionOptionsFor<Recover>>().toEqualTypeOf<Exclude<keyof ExecutionOptions, "id">>();
  for (const method of ["followUp", "resume", "recover"] as const)
    expectTypeOf<keyof NonNullable<Parameters<SessionClient[typeof method]>[1]>>().toEqualTypeOf<Exclude<keyof ExecutionOptions, "id" | "scope">>();
  expectTypeOf<keyof Parameters<SessionClient["sendSignal"]>[0]>().toEqualTypeOf<"content" | "persist" | "tagName" | "attributes" | "metadata">();
  expectTypeOf<AgentClient>().not.toHaveProperty("resume");
});

test("public remote types exclude executable adapters", () => {
  expectTypeOf<ExecutionOptions["model"]>().toEqualTypeOf<string | ModelRef | undefined>();
  expectTypeOf<SessionOptions["model"]>().not.toBeAny();
  expectTypeOf<AgentInfo["id"]>().toEqualTypeOf<string>();
  expectTypeOf<Serialized<{ createdAt: Date; method(): void }>>().toEqualTypeOf<{ createdAt: string }>();
  expectTypeOf<Awaited<ReturnType<ThreadClient["snapshot"]>>>().toHaveProperty("activeStreamId");
  expectTypeOf<Awaited<ReturnType<ThreadClient["snapshot"]>>>().toHaveProperty("currentCheckpointId");
  expectTypeOf<Awaited<ReturnType<ThreadClient["snapshot"]>>>().toHaveProperty("usage");
});
