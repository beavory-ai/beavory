import { expect, test, vi, expectTypeOf } from "vitest";
import { getEventListeners } from "node:events";
import { z } from "zod";
import { BeavoryClient } from "../src/index.js";
import type { ExecutionOptions, ExecutionOptionsFor, SessionOptions, AgentInfo, Serialized, ThreadClient, AgentClient, SessionClient, GraphClient, GraphRunClient, GraphCallOptions, GraphCallOptionsFor, GraphAnswerInput, GraphOutcomeData, JsonValue } from "../src/index.js";
import type { ModelRef } from "@beavory/core";

const count = z.object({ n: z.number() });
// What the server takes as `outputJsonSchema`: the schema's output side as JSON Schema.
const countJsonSchema = {
  $schema: "https://json-schema.org/draft/2020-12/schema", type: "object", properties: { n: { type: "number" } }, required: ["n"], additionalProperties: false,
};

test("handles are local and all runtime methods map to the existing routes", async () => {
  const fetcher = vi.fn<typeof fetch>().mockImplementation(async () => Response.json({ id: "created", items: [], nextCursor: "next" }));
  const client = new BeavoryClient({ baseURL: "http://test", fetch: fetcher });
  const agent = client.getAgent("a");
  const session = agent.sessions.get("s");
  const thread = session.thread.get("t");
  expect(fetcher).not.toHaveBeenCalled();
  const A = "/api/agents/a", S = A + "/sessions/s", T = S + "/threads/t";
  const cases: [() => Promise<unknown>, string, string, unknown?][] = [
    [() => client.listAgents(), "GET", "/api/agents"],
    [() => agent.info(), "GET", A], [() => agent.listTools(), "GET", A + "/tools"],
    [() => agent.plugins.list(), "GET", A + "/plugins"],
    [() => agent.plugins.attach("team:guard"), "POST", A + "/plugins/team%3Aguard/attach", {}],
    [() => agent.plugins.detach("team:guard"), "POST", A + "/plugins/team%3Aguard/detach", {}],
    [() => agent.generate("hi", { model: "m" }), "POST", A + "/generate", { input: "hi", options: { model: "m" } }],
    [() => agent.generate("hi", { outputSchema: count }), "POST", A + "/generate", { input: "hi", options: { outputJsonSchema: countJsonSchema } }],
    [() => agent.stream("hi", { outputSchema: count }).catch(() => undefined), "POST", A + "/stream", { input: "hi", options: { outputJsonSchema: countJsonSchema } }],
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
    [() => agent.listStreams({ status: "suspended", limit: 2 }), "GET", A + "/streams?status=suspended&limit=2"],
    [() => agent.records.append({ namespace: "notes", data: { a: 1 } }), "POST", A + "/records/notes", { data: { a: 1 } }],
    [() => agent.records.get("notes", "r"), "GET", A + "/records/notes/r"],
    [() => agent.records.list({ namespace: "notes", limit: 2 }), "GET", A + "/records/notes?limit=2"],
    [() => session.info(), "GET", S], [() => session.dispose(), "POST", S + "/dispose", {}],
    [() => session.followUp("hi"), "POST", S + "/follow-up", { input: "hi", options: {} }],
    [() => session.followUp("hi", { context: { a: 1 }, model: "m" }), "POST", S + "/follow-up", { input: "hi", options: { context: { a: 1 }, model: "m" } }],
    [() => session.followUp("hi", { disabledTools: ["refund"] }), "POST", S + "/follow-up", { input: "hi", options: { disabledTools: ["refund"] } }],
    [() => session.followUp("hi", { outputSchema: count }), "POST", S + "/follow-up", { input: "hi", options: { outputJsonSchema: countJsonSchema } }],
    [() => session.resume({ interrupt: { id: "i" }, value: 1 }, { outputSchema: count }), "POST", S + "/resume", { interrupt: { id: "i" }, value: 1, options: { outputJsonSchema: countJsonSchema } }],
    [() => session.recover({ streamId: "run" }, { outputSchema: count }), "POST", S + "/recover", { streamId: "run", options: { outputJsonSchema: countJsonSchema } }],
    [() => session.resume({ interrupt: { id: "i", threadId: "t" } as { id: string }, value: true }, { modelOptions: { temperature: 0 } }), "POST", S + "/resume",
    { interrupt: { id: "i" }, value: true, options: { modelOptions: { temperature: 0 } } }],
    [() => session.recover({ streamId: "run" }, { limits: { maxTurns: 1 } }), "POST", S + "/recover", { streamId: "run", options: { limits: { maxTurns: 1 } } }],
    [() => session.sendSignal({ content: "note", persist: true }), "POST", S + "/signals", { content: "note", persist: true }],
    [() => session.abort(), "POST", S + "/abort", {}],
    [() => session.followUp.count(), "GET", S + "/queue"], [() => session.followUp.isEmpty(), "GET", S + "/queue"],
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

test("Session and Thread reads send scope as the JSON scope query, as records.get does", async () => {
  const fetcher = vi.fn<typeof fetch>().mockImplementation(async () => Response.json({ count: 0, isEmpty: true, items: [], nextCursor: null }));
  const session = new BeavoryClient({ baseURL: "http://test", fetch: fetcher }).getAgent("a").sessions.get("s");
  const thread = session.thread.get("t");
  const scope = { team: "a" }, q = "scope=" + encodeURIComponent(JSON.stringify(scope));
  const S = "/api/agents/a/sessions/s", T = S + "/threads/t";
  const cases: [() => Promise<unknown>, string][] = [
    [() => session.info({ scope }), S], [() => session.followUp.count({ scope }), S + "/queue"], [() => session.followUp.isEmpty({ scope }), S + "/queue"],
    [() => session.model.info({ scope }), S + "/model"], [() => session.model.list({ scope }), S + "/models"],
    [() => session.state.get({ scope }), S + "/state"], [() => session.thread.list({ scope, limit: 2 }), S + "/threads?" + q + "&limit=2"],
    [() => thread.info({ scope }), T], [() => thread.snapshot({ scope }), T + "/snapshot"],
    [() => thread.getHistory({ scope }), T + "/history"], [() => thread.listCheckpoints({ scope }), T + "/checkpoints"],
    [() => thread.getCheckpoint("cp", { scope }), T + "/checkpoints/cp"], [() => thread.getStream("run", { scope }), T + "/streams/run"],
    [() => thread.getInterrupt("i", { scope }), T + "/interrupts/i"], [() => thread.listStreams({ scope, status: "failed" }), T + "/streams?" + q + "&status=failed"],
    [() => thread.listTurns({ scope }), T + "/turns"], [() => thread.listModelAttempts({ scope }), T + "/model-attempts"],
    [() => thread.listToolExecutions({ scope }), T + "/tool-executions"], [() => thread.listInterrupts({ scope }), T + "/interrupts"],
  ];
  for (const [call, path] of cases) {
    fetcher.mockClear();
    await call();
    expect(String(fetcher.mock.calls[0]![0]), path).toBe("http://test" + path + (path.includes("?") ? "" : "?" + q));
  }
  fetcher.mockResolvedValueOnce(new Response("", { headers: { "content-type": "text/event-stream" } }));
  const stream = await session.state.stream({ scope });
  expect(String(fetcher.mock.calls.at(-1)![0])).toBe("http://test" + S + "/state/stream?" + q);
  for await (const _event of stream);
});

test("evals operations map to the evals routes", async () => {
  const fetcher = vi.fn<typeof fetch>().mockImplementation(async () => Response.json({ id: "created", items: [], nextCursor: null }));
  const { evals } = new BeavoryClient({ baseURL: "http://test", fetch: fetcher });
  const E = "/api/evals", D = E + "/datasets/d", X = E + "/experiments/x", scope = { team: "a" }, scoped = "scope=" + encodeURIComponent('{"team":"a"}').replaceAll("%20", "+");
  const answers = [{ tool: "refund", anyArguments: true as const, output: "ok" }];
  const cases: [() => Promise<unknown>, string, string, unknown?][] = [
    [() => evals.datasets.create({ agentId: "a", scope }), "POST", E + "/datasets", { agentId: "a", scope }],
    [() => evals.datasets.get("d", { scope }), "GET", `${D}?${scoped}`],
    [() => evals.datasets.get("a/b"), "GET", E + "/datasets/a%2Fb"],
    [() => evals.datasets.list(), "GET", E + "/datasets"], [() => evals.datasets.list({ agentId: "a", limit: 2 }), "GET", E + "/datasets?agentId=a&limit=2"],
    [() => evals.datasets.update("d", { description: null }, { scope }), "PATCH", D, { description: null, scope }],
    [() => evals.datasets.delete("d", { scope }), "DELETE", `${D}?${scoped}`],
    [() => evals.cases.create({ datasetId: "d", input: "hi" }, { scope }), "POST", D + "/cases", { input: "hi", scope }],
    [() => evals.cases.createFromRun({ datasetId: "d", streamId: "s" }), "POST", D + "/cases/from-run", { streamId: "s" }],
    [() => evals.cases.get("c"), "GET", E + "/cases/c"], [() => evals.cases.list({ datasetId: "d", cursor: "n" }), "GET", D + "/cases?cursor=n"],
    [() => evals.cases.update("c", { input: "x" }), "PATCH", E + "/cases/c", { input: "x" }], [() => evals.cases.delete("c"), "DELETE", E + "/cases/c"],
    [() => evals.experiments.start({ datasetId: "d", model: "m", instructions: "Hi", repeat: 3, concurrency: 2, scope }), "POST", D + "/experiments", { model: "m", instructions: "Hi", repeat: 3, concurrency: 2, scope }],
    [() => evals.experiments.get("x"), "GET", X], [() => evals.experiments.list({ datasetId: "d", scope }), "GET", `${D}/experiments?${scoped}`],
    [() => evals.experiments.results("x", { status: "waiting" }), "GET", X + "/results?status=waiting"],
    [() => evals.experiments.answer("x", { resultId: "r", answers }, { concurrency: 2 }), "POST", X + "/answer", { resultId: "r", answers, concurrency: 2 }],
    [() => evals.experiments.continue("x"), "POST", X + "/continue", {}], [() => evals.experiments.cancel("x", { scope }), "POST", X + "/cancel", { scope }],
    [() => evals.experiments.compare("base", "x", { scope }), "GET", `${X}/compare?${scoped}&baselineId=base`],
    [() => evals.experiments.delete("x"), "DELETE", X],
    [() => evals.scorers.list(), "GET", E + "/scorers"],
    [() => evals.monitor.scores({ agentId: "a" }), "GET", E + "/scores?agentId=a"],
    [() => evals.monitor.scores({ agentId: "a", scorer: null, passed: false, streamId: "s", limit: 2 }), "GET", E + "/scores?agentId=a&passed=false&streamId=s&limit=2&scorer="],
    [() => evals.monitor.summary({ agentId: "a", since: "2026-12-01", scope }), "GET", `${E}/scores/summary?agentId=a&since=2026-12-01&${scoped}`],
    [() => evals.monitor.delete({ streamId: "s" }, { scope }), "DELETE", `${E}/scores/s?${scoped}`],
    [() => evals.feedback.create({ streamId: "s", score: 0, comment: "Bad" }, { scope }), "POST", E + "/feedback", { streamId: "s", score: 0, comment: "Bad", scope }],
  ];
  expect(fetcher).not.toHaveBeenCalled();
  const { signal } = new AbortController();
  for (const [call, method, path, body] of cases) {
    await call();
    const [url, init] = fetcher.mock.lastCall!;
    expect([init!.method, url, init!.body === undefined ? undefined : JSON.parse(init!.body as string)]).toEqual([method, "http://test" + path, body]);
  }
  await evals.experiments.start({ datasetId: "d", signal });
  expect(fetcher.mock.lastCall![1]).toMatchObject({ signal, body: "{}" });
  await evals.cases.delete("c", { signal });
  expect(fetcher.mock.lastCall![1]!.signal).toBe(signal);
});

test("graph handles are local and map to the graph routes", async () => {
  const fetcher = vi.fn<typeof fetch>().mockImplementation(async () => Response.json({ runId: "r", items: [], nextCursor: "next" }));
  const client = new BeavoryClient({ baseURL: "http://test", fetch: fetcher });
  const graph = client.getGraph("g");
  const run = graph.runs.get("r");
  expect(fetcher).not.toHaveBeenCalled();
  expect([graph.id, run.id]).toEqual(["g", "r"]);
  const G = "/api/graphs/g", R = G + "/runs/r";
  const cases: [() => Promise<unknown>, string, string, unknown?][] = [
    [() => client.listGraphs(), "GET", "/api/graphs"],
    [() => graph.info(), "GET", G],
    // A new run always sends a runId, so the client knows it without the response header.
    [() => graph.run({ text: "hi" }, { scope: { project: "p" } }), "POST", G + "/run", { input: { text: "hi" }, options: { scope: { project: "p" }, runId: expect.stringMatching(/^[0-9a-f-]{36}$/) } }],
    [() => graph.runs.list({ status: "suspended", limit: 2 }), "GET", G + "/runs?status=suspended&limit=2"],
    [() => run.info(), "GET", R],
    [() => run.steps({ limit: 2, cursor: "next" }), "GET", R + "/steps?limit=2&cursor=next"],
    // The mocked JSON answer is not SSE; only the request matters here.
    [() => graph.stream({}, { runId: "order-42", maxSteps: 5 }).catch(() => undefined), "POST", G + "/stream", { input: {}, options: { runId: "order-42", maxSteps: 5 } }],
    [() => graph.run({}, { runId: "order-42", maxSteps: 5, context: { tenant: "a" } }), "POST", G + "/run", { input: {}, options: { runId: "order-42", maxSteps: 5, context: { tenant: "a" } } }],
    // A run's interrupt is passed as is; only its id is sent.
    [() => graph.run({ resume: { runId: "r", answers: [{ interrupt: { id: "0:a", node: "a" } as { id: string }, value: 1 }] } }, { maxSteps: 5 }), "POST", G + "/run",
    { resume: { runId: "r", answers: [{ interrupt: { id: "0:a" }, value: 1 }] }, options: { maxSteps: 5 } }],
    [() => graph.stream({ resume: { runId: "r", answers: [] } }).catch(() => undefined), "POST", G + "/stream", { resume: { runId: "r", answers: [] }, options: {} }],
    [() => graph.run({ recover: { runId: "r" } }, { maxSteps: 5 }), "POST", G + "/run", { recover: { runId: "r" }, options: { maxSteps: 5 } }],
    [() => graph.stream({ recover: { runId: "r" } }).catch(() => undefined), "POST", G + "/stream", { recover: { runId: "r" }, options: {} }],
    [() => run.abort({ reason: "stop", scope: { project: "p" } }), "POST", R + "/abort", { reason: "stop", scope: { project: "p" } }],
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

test("request cancellation is never serialized into execution/domain bodies; a call with a signal gets a callId", async () => {
  const fetcher = vi.fn<typeof fetch>().mockImplementation(async () => Response.json({}));
  const agent = new BeavoryClient({ baseURL: "http://test", fetch: fetcher }).getAgent("a");
  const signal = new AbortController().signal;
  await agent.generate("hi", { signal });
  const { callId } = JSON.parse(String(fetcher.mock.calls[0]![1]!.body));
  expect(callId).toMatch(/^[0-9a-f-]{36}$/);
  expect(fetcher.mock.calls[0]![1]!.body).toBe(`{"input":"hi","options":{},"callId":"${callId}"}`);
  expect(fetcher.mock.calls[0]![1]!.signal).toBeInstanceOf(AbortSignal);
  await agent.generate("hi", { signal, id: "mine" });
  const second = JSON.parse(String(fetcher.mock.calls[1]![1]!.body));
  expect(second).toEqual({ input: "hi", options: { id: "mine" }, callId: expect.any(String) });
  expect(second.callId).not.toBe(callId);
  await agent.generate("hi");
  expect(fetcher.mock.calls[2]![1]!.body).toBe('{"input":"hi","options":{}}');
});

test("followUp count and isEmpty read the queue route", async () => {
  const fetcher = vi.fn<typeof fetch>().mockImplementation(async () => Response.json({ count: 2, isEmpty: false }));
  const queue = new BeavoryClient({ baseURL: "http://test", fetch: fetcher }).getAgent("a").sessions.get("s").followUp;
  expect(await queue.count()).toBe(2);
  expect(await queue.isEmpty()).toBe(false);
  expect(fetcher.mock.calls.map(([url]) => String(url))).toEqual(["http://test/api/agents/a/sessions/s/queue", "http://test/api/agents/a/sessions/s/queue"]);
});

const cancelledState = { status: "cancelled", messages: [], currentMessage: null, tools: [], interrupt: null, queuedInputs: 0, error: null };

/**
 * Like a server: holds each call until the abort route accepts its abort, then answers the cancelled outcome (an SSE body
 * ending with the cancelled state for `/stream`). The abort route answers `aborts` in order, then 204. A request whose
 * signal aborts is recorded as closed and rejects with the reason.
 */
function cancellable(aborts: Response[] = []) {
  const order: string[] = [];
  const held: (() => void)[] = [];
  const fetcher = vi.fn<typeof fetch>().mockImplementation(async (url, init) => {
    const path = new URL(String(url)).pathname;
    order.push(path);
    if (path.endsWith("/abort")) {
      const answer = aborts.shift() ?? new Response(null, { status: 204 });
      if (answer.ok) for (const answerHeld of held.splice(0)) answerHeld();
      return answer;
    }
    return new Promise<Response>((resolve, reject) => {
      held.push(() => resolve(path.endsWith("/stream")
        ? new Response(`event: state.changed\ndata: ${JSON.stringify({ type: "state.changed", timestamp: "t", payload: { state: cancelledState } })}\n\n`, { headers: { "content-type": "text/event-stream" } })
        : Response.json({ status: "cancelled", reason: "user left" })));
      init!.signal!.addEventListener("abort", () => { order.push("closed " + path); reject(init!.signal!.reason); });
    });
  });
  return { order, fetcher, agent: new BeavoryClient({ baseURL: "http://test", fetch: fetcher }).getAgent("a") };
}
const callIdOf = (fetcher: { mock: { calls: Parameters<typeof fetch>[] } }) => JSON.parse(String(fetcher.mock.calls[0]![1]!.body)).callId as string;
const refusal = (status: number, code: string) => Response.json({ error: { source: "beavory", name: "BeavoryError", code, message: code, retryable: false } }, { status });

test("aborting a call's signal aborts that call on the server and resolves the cancelled outcome, as core does", async () => {
  const { order, fetcher, agent } = cancellable([refusal(404, "NotFound")]);
  const control = new AbortController();
  const generating = agent.generate("hi", { signal: control.signal, scope: { team: "a" } });
  control.abort("user left");
  expect(await generating).toEqual({ status: "cancelled", reason: "user left" });
  const id = callIdOf(fetcher);
  // Before the call's request reaches the server, the abort route answers 404: the client retries while no response came.
  expect(order).toEqual(["/api/agents/a/generate", `/api/agents/a/calls/${id}/abort`, `/api/agents/a/calls/${id}/abort`]);
  expect(JSON.parse(String(fetcher.mock.calls[2]![1]!.body))).toEqual({ reason: "user left", scope: { team: "a" } });

  // The server refuses a reason that cannot be stored; a signal cannot, so it is left out and the default recorded.
  const odd = cancellable(), unstorable = new AbortController();
  const cancelled = odd.agent.generate("hi", { signal: unstorable.signal });
  unstorable.abort("a\0b");
  expect(await cancelled).toMatchObject({ status: "cancelled" });
  expect(JSON.parse(String(odd.fetcher.mock.calls[1]![1]!.body))).toEqual({});

  // Aborted before its response, a stream still opens and ends with the cancelled state.
  const recover = cancellable([refusal(404, "NotFound")]);
  const recovering = new AbortController();
  const recovered = recover.agent.stream({ recover: { threadId: "t", streamId: "failed" } }, { signal: recovering.signal });
  recovering.abort(new DOMException("Stop", "AbortError"));
  const states = [];
  for await (const event of await recovered) states.push(event.payload.state.status);
  expect(states).toEqual(["cancelled"]);
  expect(recover.order).toEqual(["/api/agents/a/stream", ...Array(2).fill(`/api/agents/a/calls/${callIdOf(recover.fetcher)}/abort`)]);
  expect(JSON.parse(String(recover.fetcher.mock.calls[2]![1]!.body))).toEqual({});

  const resume = cancellable();
  const resuming = new AbortController();
  // The abort names the call, so an interrupt without its streamId is enough.
  const interrupt = { id: "i", threadId: "t" };
  const resumed = resume.agent.generate({ resume: { interrupt, value: true } }, { signal: resuming.signal });
  resuming.abort("stop");
  expect(await resumed).toMatchObject({ status: "cancelled" });
  expect(resume.order).toEqual(["/api/agents/a/generate", `/api/agents/a/calls/${callIdOf(resume.fetcher)}/abort`]);
  expect(JSON.parse(String(resume.fetcher.mock.calls[0]![1]!.body))).toEqual({ resume: { interrupt: { id: "i", threadId: "t" }, value: true }, options: {}, callId: callIdOf(resume.fetcher) });

  const early = cancellable();
  const aborted = new AbortController();
  aborted.abort("already");
  await expect(early.agent.generate("hi", { signal: aborted.signal })).rejects.toBe("already");
  expect(early.fetcher).not.toHaveBeenCalled();
});

test("the client stops retrying a 404 abort after 30 seconds and then closes the request", async () => {
  vi.useFakeTimers();
  try {
    const { order, agent } = cancellable(Array.from({ length: 1000 }, () => refusal(404, "NotFound")));
    const control = new AbortController();
    const call = agent.generate("hi", { signal: control.signal });
    const settled = expect(call).rejects.toBe("stop");
    control.abort("stop");
    await vi.advanceTimersByTimeAsync(29_000);
    expect(order).not.toContain("closed /api/agents/a/generate");
    await vi.advanceTimersByTimeAsync(1_100);
    await settled;
    expect(order.at(-1)).toBe("closed /api/agents/a/generate");
  } finally { vi.useRealTimers(); }
});

test("when the server refuses the abort, the call closes its request and rejects with the reason", async () => {
  for (const answer of [refusal(403, "Forbidden"), refusal(409, "InvalidTransition")]) {
    const refused = cancellable([answer]);
    const control = new AbortController();
    const call = refused.agent.generate("hi", { signal: control.signal });
    control.abort("stop");
    await expect(call).rejects.toBe("stop");
    expect(refused.order).toEqual(["/api/agents/a/generate", expect.stringMatching(/\/abort$/), "closed /api/agents/a/generate"]);
  }
});

test("a call's own 4xx stays its error after its abort succeeded; core's refusal of a call aborted before it started becomes the signal's reason", async () => {
  const failing = (code: string) => {
    let refuse!: () => void;
    const fetcher = vi.fn<typeof fetch>().mockImplementation(async (url) => {
      if (new URL(String(url)).pathname.endsWith("/abort")) { refuse(); return new Response(null, { status: 204 }); }
      await new Promise<void>(done => { refuse = done; });
      return refusal(409, code);
    });
    return new BeavoryClient({ baseURL: "http://test", fetch: fetcher });
  };
  const calls: ((client: BeavoryClient, signal: AbortSignal) => Promise<unknown>)[] = (["generate", "stream"] as const).flatMap(method => [
    (client: BeavoryClient, signal: AbortSignal) => client.getAgent("a")[method]("hi", { signal }),
    (client: BeavoryClient, signal: AbortSignal) => client.getAgent("a")[method]({ resume: { interrupt: { id: "i", threadId: "t" }, value: 1 } }, { signal }),
    (client: BeavoryClient, signal: AbortSignal) => client.getAgent("a")[method]({ recover: { threadId: "t", streamId: "s" } }, { signal }),
    (client: BeavoryClient, signal: AbortSignal) => client.getGraph("g")[method === "generate" ? "run" : method]({ resume: { runId: "r", answers: [] } }, { signal }),
  ]);
  for (const call of calls) for (const code of ["ThreadBusy", "Cancelled"]) {
    const control = new AbortController(), result = call(failing(code), control.signal);
    control.abort("stop");
    if (code === "Cancelled") await expect(result).rejects.toBe("stop");
    else await expect(result).rejects.toMatchObject({ name: "BeavoryClientError", status: 409, remote: { code } });
  }
});

test("a refused call or a finished one leaves no listener on its signal", async () => {
  const control = new AbortController();
  const agent = new BeavoryClient({ baseURL: "http://test", fetch: async () => Response.json({}) }).getAgent("a");
  await agent.generate("hi", { signal: control.signal });
  await expect(agent.generate({ recover: { threadId: "t", streamId: "s" } }, { signal: control.signal })).resolves.toBeDefined();
  await expect(agent.generate({ resume: 1 } as unknown as { recover: { threadId: string; streamId: string } }, { signal: control.signal })).rejects.toMatchObject({ code: "InvalidConfiguration" });
  expect(getEventListeners(control.signal, "abort")).toHaveLength(0);
});

/** A Session whose call requests are held until `answer()`; each answers a receipt named after its body's input. */
function heldSession() {
  const order: string[] = [];
  const bodies: unknown[] = [];
  const held: (() => void)[] = [];
  const fetcher = vi.fn<typeof fetch>().mockImplementation(async (url, init) => {
    const path = new URL(String(url)).pathname;
    order.push(path);
    if (path.endsWith("/abort")) { bodies.push(JSON.parse(String(init!.body))); return new Response(null, { status: 204 }); }
    return new Promise<Response>((resolve, reject) => {
      held.push(() => resolve(Response.json({ streamId: "s-" + path.split("/").at(-1), threadId: "t" }, { status: 202 })));
      init!.signal?.addEventListener("abort", () => { order.push("closed " + path); reject(init!.signal!.reason); });
    });
  });
  const session = new BeavoryClient({ baseURL: "http://test", fetch: fetcher }).getAgent("a").sessions.get("s");
  return { order, bodies, session, answer: () => { for (const answer of held.splice(0)) answer(); } };
}

test("a Session call's signal cancels its execution through the Session abort route for the receipt's stream, as in core", async () => {
  const S = "/api/agents/a/sessions/s";
  // Aborted before the receipt: the request stays open, then the abort names the receipt's stream.
  const early = heldSession();
  const stopping = new AbortController();
  const queued = early.session.followUp("hi", { signal: stopping.signal });
  stopping.abort("not now");
  await vi.waitFor(() => expect(early.order).toEqual([S + "/follow-up"]));
  early.answer();
  expect(await queued).toEqual({ streamId: "s-follow-up", threadId: "t" });
  await vi.waitFor(() => expect(early.order).toEqual([S + "/follow-up", S + "/abort"]));
  expect(early.bodies).toEqual([{ reason: "not now", streamId: "s-follow-up" }]);

  // Aborted after the receipt, like a core signal that outlives the call: resume and recover too.
  for (const call of [
    (session: SessionClient, signal: AbortSignal) => session.resume({ interrupt: { id: "i" }, value: 1 }, { signal }),
    (session: SessionClient, signal: AbortSignal) => session.recover({ streamId: "failed" }, { signal }),
  ]) {
    const late = heldSession();
    const control = new AbortController();
    const receipt = call(late.session, control.signal);
    await vi.waitFor(() => expect(late.order).toHaveLength(1));
    late.answer();
    const { streamId } = await receipt;
    control.abort(new DOMException("Stop", "AbortError"));
    await vi.waitFor(() => expect(late.bodies).toEqual([{ streamId }]));
  }

  const already = heldSession();
  await expect(already.session.followUp("hi", { signal: AbortSignal.abort("gone") })).rejects.toBe("gone");
  expect(already.order).toEqual([]);
});

test("a Session call aborted before its receipt returns the receipt at once, as in core, and its abort settles in the background", async () => {
  // The abort route answers once the cancellation is stored; then a refusal, which must not surface as an unhandled rejection.
  for (const stored of [new Response(null, { status: 204 }), refusal(500, "Internal")]) {
    let store!: () => void;
    const bodies: unknown[] = [];
    const fetcher = vi.fn<typeof fetch>().mockImplementation(async (url, init) => {
      if (String(url).endsWith("/abort")) {
        bodies.push(JSON.parse(String(init!.body)));
        await new Promise<void>(done => { store = done; });
        return stored;
      }
      return Response.json({ streamId: "s1", threadId: "t" }, { status: 202 });
    });
    const session = new BeavoryClient({ baseURL: "http://test", fetch: fetcher }).getAgent("a").sessions.get("s");
    const control = new AbortController();
    const call = session.followUp("hi", { signal: control.signal });
    control.abort("not now");
    expect(await call).toEqual({ streamId: "s1", threadId: "t" });
    await vi.waitFor(() => expect(bodies).toEqual([{ reason: "not now", streamId: "s1" }]));
    store();
    await new Promise(resolve => setTimeout(resolve, 20));
  }
});

test("a reused Session call signal keeps one listener per call until it aborts, then none; a failed call drops its listener", async () => {
  const { order, bodies, session, answer } = heldSession();
  const shared = new AbortController();
  const calls = Array.from({ length: 12 }, (_, i) => session.followUp("hi " + i, { signal: shared.signal }));
  await vi.waitFor(() => expect(order).toHaveLength(12));
  answer();
  await Promise.all(calls);
  expect(getEventListeners(shared.signal, "abort")).toHaveLength(12);
  shared.abort("stop");
  expect(getEventListeners(shared.signal, "abort")).toHaveLength(0);
  await vi.waitFor(() => expect(bodies).toHaveLength(12));
  shared.abort("again");
  await new Promise(resolve => setTimeout(resolve, 20));
  expect(bodies).toHaveLength(12);

  const failing = new BeavoryClient({ baseURL: "http://test", fetch: async () => refusal(409, "SessionBusy") }).getAgent("a").sessions.get("s");
  const kept = new AbortController();
  await expect(failing.followUp("hi", { signal: kept.signal })).rejects.toMatchObject({ status: 409 });
  expect(getEventListeners(kept.signal, "abort")).toHaveLength(0);
});

test("a Session call aborted before its receipt closes the request after 30 seconds without one", async () => {
  vi.useFakeTimers();
  try {
    const { order, session } = heldSession();
    const control = new AbortController();
    const call = session.followUp("hi", { signal: control.signal });
    const settled = expect(call).rejects.toBe("stop");
    control.abort("stop");
    await vi.advanceTimersByTimeAsync(29_000);
    expect(order).toEqual(["/api/agents/a/sessions/s/follow-up"]);
    await vi.advanceTimersByTimeAsync(1_100);
    await settled;
    expect(order).toEqual(["/api/agents/a/sessions/s/follow-up", "closed /api/agents/a/sessions/s/follow-up"]);
  } finally { vi.useRealTimers(); }
});

const graphOutcome = { graphId: "g", runId: "x", status: "cancelled", reason: "user left", state: {}, interrupts: [], error: null, startedAt: "t", endedAt: "t" };
/** Like `cancellable`, for graph runs: each call is held until the run's abort route accepts the abort. */
function cancellableGraph(aborts: Response[] = []) {
  const order: string[] = [];
  const held: (() => void)[] = [];
  const fetcher = vi.fn<typeof fetch>().mockImplementation(async (url, init) => {
    const path = new URL(String(url)).pathname;
    order.push(path);
    if (path.endsWith("/abort")) {
      const answer = aborts.shift() ?? new Response(null, { status: 204 });
      if (answer.ok) for (const answerHeld of held.splice(0)) answerHeld();
      return answer;
    }
    return new Promise<Response>((resolve, reject) => {
      held.push(() => resolve(path.endsWith("/stream")
        ? new Response(`event: graph.end\ndata: ${JSON.stringify({ type: "graph.end", outcome: graphOutcome })}\n\n`, { headers: { "content-type": "text/event-stream", "beavory-run-id": "x" } })
        : Response.json(graphOutcome)));
      init!.signal!.addEventListener("abort", () => { order.push("closed " + path); reject(init!.signal!.reason); });
    });
  });
  return { order, fetcher, graph: new BeavoryClient({ baseURL: "http://test", fetch: fetcher }).getGraph("g") };
}

test("aborting a graph call's signal aborts that call on the server and resolves the cancelled outcome", async () => {
  const { order, fetcher, graph } = cancellableGraph([refusal(404, "NotFound")]);
  const control = new AbortController();
  const running = graph.run({}, { signal: control.signal, scope: { team: "a" } });
  control.abort("user left");
  expect(await running).toEqual(graphOutcome);
  const id = callIdOf(fetcher);
  // Before the call's request reaches the server, the abort route answers 404: the client retries while no response came.
  expect(order).toEqual(["/api/graphs/g/run", `/api/graphs/g/calls/${id}/abort`, `/api/graphs/g/calls/${id}/abort`]);
  expect(JSON.parse(String(fetcher.mock.calls[2]![1]!.body))).toEqual({ reason: "user left", scope: { team: "a" } });

  const mine = cancellableGraph();
  const stopping = new AbortController();
  const streamed = mine.graph.stream({}, { signal: stopping.signal, runId: "order-1" });
  stopping.abort(new DOMException("Stop", "AbortError"));
  const events = [];
  for await (const event of await streamed) events.push(event.type);
  expect(events).toEqual(["graph.end"]);
  expect(mine.order).toEqual(["/api/graphs/g/stream", `/api/graphs/g/calls/${callIdOf(mine.fetcher)}/abort`]);
  expect(JSON.parse(String(mine.fetcher.mock.calls[1]![1]!.body))).toEqual({});

  const resume = cancellableGraph();
  const resuming = new AbortController();
  const resumed = resume.graph.run({ resume: { runId: "waiting", answers: [] } }, { signal: resuming.signal });
  resuming.abort("stop");
  expect(await resumed).toMatchObject({ status: "cancelled" });
  expect(resume.order).toEqual(["/api/graphs/g/run", `/api/graphs/g/calls/${callIdOf(resume.fetcher)}/abort`]);
  expect(JSON.parse(String(resume.fetcher.mock.calls[0]![1]!.body))).toEqual({ resume: { runId: "waiting", answers: [] }, options: {}, callId: callIdOf(resume.fetcher) });

  // Any other refusal closes the request.
  const refused = cancellableGraph([refusal(409, "GraphRunConflict")]);
  const control2 = new AbortController();
  const call = refused.graph.run({}, { signal: control2.signal });
  control2.abort("stop");
  await expect(call).rejects.toBe("stop");
  expect(refused.order).toEqual(["/api/graphs/g/run", expect.stringMatching(/\/abort$/), "closed /api/graphs/g/run"]);

  const early = cancellableGraph();
  const aborted = new AbortController();
  aborted.abort("already");
  await expect(early.graph.run({}, { signal: aborted.signal })).rejects.toBe("already");
  expect(early.fetcher).not.toHaveBeenCalled();
});

test("graph call types: one run/stream pair takes input or a resume, and runs have no resume methods", () => {
  expectTypeOf<GraphRunClient>().not.toHaveProperty("resume");
  expectTypeOf<GraphRunClient>().not.toHaveProperty("resumeStream");
  expectTypeOf<Awaited<ReturnType<GraphClient["stream"]>>["runId"]>().toEqualTypeOf<string>();
  expectTypeOf<Awaited<ReturnType<GraphClient["run"]>>>().toEqualTypeOf<GraphOutcomeData>();
  expectTypeOf<keyof GraphCallOptions>().toEqualTypeOf<"signal" | "runId" | "maxSteps" | "scope" | "context">();
  // A resume names its run in `resume.runId`; the server refuses an options `runId` with 400.
  type ResumeOptions = GraphCallOptionsFor<{ resume: { runId: string; answers: [] } }>;
  expectTypeOf<Exclude<keyof ResumeOptions, "runId">>().toEqualTypeOf<"signal" | "maxSteps" | "scope" | "context">();
  expectTypeOf<ResumeOptions["runId"]>().toEqualTypeOf<undefined>();
  // A recover names its run in `recover.runId` too.
  type RecoverOptions = GraphCallOptionsFor<{ recover: { runId: string } }>;
  expectTypeOf<Exclude<keyof RecoverOptions, "runId">>().toEqualTypeOf<"signal" | "maxSteps" | "scope" | "context">();
  expectTypeOf<RecoverOptions["runId"]>().toEqualTypeOf<undefined>();
  if (false) {
    const graph = {} as GraphClient;
    // Excess property checks catch only a literal; a pre-built options variable must be refused too.
    const options = { runId: "new", maxSteps: 5 };
    // @ts-expect-error a resume takes no runId option
    void graph.run({ resume: { runId: "r", answers: [] } }, options);
    // @ts-expect-error a resume takes no runId option
    void graph.stream({ resume: { runId: "r", answers: [] } }, options);
    void graph.run({ topic: "new" }, options);
    void graph.run({ resume: { runId: "r", answers: [] } }, { maxSteps: options.maxSteps });
    // @ts-expect-error a recover takes no runId option
    void graph.run({ recover: { runId: "r" } }, options);
    void graph.stream({ recover: { runId: "r" } }, { maxSteps: 5 });
  }
  expectTypeOf<GraphAnswerInput>().toEqualTypeOf<{ interrupt: { id: string }; value: JsonValue }>();
});

test("a graph recover with any other key is rejected before any request, as in core", async () => {
  const fetcher = vi.fn<typeof fetch>();
  const graph = new BeavoryClient({ baseURL: "http://test", fetch: fetcher }).getGraph("g");
  for (const input of [
    { recover: { runId: "r" }, extra: 1 }, { recover: { runId: "r" }, resume: { runId: "r", answers: [] } },
    { recover: null }, { recover: "r" }, { recover: [] }, { recover: {} }, { recover: { runId: 1 } }, { recover: { runId: "r", answers: [] } },
  ] as never[])
    for (const call of [() => graph.run(input), () => graph.stream(input)])
      await expect(call()).rejects.toMatchObject({ name: "BeavoryClientError", code: "InvalidConfiguration", message: "recover takes only { runId }" });
  expect(fetcher).not.toHaveBeenCalled();
});

test("an Agent recover that is not exactly { threadId, streamId } is rejected before any request, as in core", async () => {
  const fetcher = vi.fn<typeof fetch>();
  const agent = new BeavoryClient({ baseURL: "http://test", fetch: fetcher }).getAgent("a");
  for (const recover of [{ threadId: "t", streamId: "s", extra: 1 }, null, "s", [], 1]) {
    const input = { recover } as never;
    for (const call of [() => agent.generate(input), () => agent.stream(input)])
      await expect(call(), JSON.stringify(recover)).rejects.toMatchObject({ name: "BeavoryClientError", code: "InvalidConfiguration", message: "recover takes only { threadId, streamId }" });
  }
  // A Session recover names only its stream; a target that is not an object is rejected the same way.
  const session = agent.sessions.get("s");
  for (const input of [null, "s", [], 1] as never[])
    await expect(session.recover(input), JSON.stringify(input)).rejects.toMatchObject({ name: "BeavoryClientError", code: "InvalidConfiguration", message: "recover takes { streamId }" });
  expect(fetcher).not.toHaveBeenCalled();
});

test("a resume without an interrupt object is rejected before any request with core's message", async () => {
  const fetcher = vi.fn<typeof fetch>();
  const agent = new BeavoryClient({ baseURL: "http://test", fetch: fetcher }).getAgent("a");
  for (const resume of [null, {}, { interrupt: null, value: 1 }, "s", []]) {
    const input = { resume } as never;
    for (const call of [() => agent.generate(input), () => agent.stream(input)])
      await expect(call(), JSON.stringify(resume)).rejects.toMatchObject({ name: "BeavoryClientError", code: "InvalidConfiguration", message: "resume takes { interrupt: { id, threadId }, value }" });
  }
  const session = agent.sessions.get("s");
  for (const input of [null, {}, { interrupt: null, value: 1 }, "s"] as never[])
    await expect(session.resume(input), JSON.stringify(input)).rejects.toMatchObject({ name: "BeavoryClientError", code: "InvalidConfiguration", message: "resume takes { interrupt: { id }, value }" });
  expect(fetcher).not.toHaveBeenCalled();
});

test("an Agent call with both resume and recover, or neither set, is rejected before any request, as in core", async () => {
  const fetcher = vi.fn<typeof fetch>();
  const agent = new BeavoryClient({ baseURL: "http://test", fetch: fetcher }).getAgent("a");
  const both = { resume: { interrupt: { id: "i", threadId: "t" }, value: 1 }, recover: { threadId: "t", streamId: "s" } };
  for (const input of [both, { resume: undefined, recover: undefined }] as never[])
    for (const call of [() => agent.generate(input), () => agent.stream(input)])
      await expect(call()).rejects.toMatchObject({ name: "BeavoryClientError", code: "InvalidConfiguration", message: "Choose resume or recover" });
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

const state = (status: string, output: unknown) => ({ status, messages: [], currentMessage: null, tools: [], interrupt: null, queuedInputs: 0, error: null, output });
const sse = (...states: object[]) => new Response(states.map(value => `event: state.changed\ndata: ${JSON.stringify({ type: "state.changed", timestamp: "t", payload: { state: value } })}\n\n`).join(""),
  { headers: { "content-type": "text/event-stream" } });

test("an outputSchema parses a completed output, typed by the schema, as core does", async () => {
  const fetcher = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ status: "completed", output: { n: 3 } }))
    .mockResolvedValueOnce(sse(state("running", { n: "partial" }), state("completed", { n: 4 })));
  const agent = new BeavoryClient({ baseURL: "http://test", fetch: fetcher }).getAgent("a");
  const withDefault = z.object({ n: z.number(), unit: z.string().default("kg") });
  const result = await agent.generate("count", { outputSchema: withDefault });
  expectTypeOf(result.output).toEqualTypeOf<{ n: number; unit: string } | null>();
  // The model writes the schema's output side, so a defaulted key is required and sent without its default.
  expect(JSON.parse(String(fetcher.mock.calls[0]![1]!.body)).options.outputJsonSchema).toMatchObject({ properties: { unit: { type: "string" } }, required: ["n", "unit"] });
  expect(String(fetcher.mock.calls[0]![1]!.body)).not.toContain('"default"');
  expect(result.output).toEqual({ n: 3, unit: "kg" });
  const outputs: unknown[] = [];
  for await (const event of await agent.stream("count", { outputSchema: count })) outputs.push(event.payload.state.output);
  // Partial outputs while the answer streams stay as sent.
  expect(outputs).toEqual([{ n: "partial" }, { n: 4 }]);
});

test("generate types output by the call's outputSchema, as core does", () => {
  if (false) {
    const agent = {} as AgentClient;
    const typed = async () => (await agent.generate("…", { outputSchema: z.object({ n: z.number() }) })).output;
    expectTypeOf<Awaited<ReturnType<typeof typed>>>().toEqualTypeOf<{ n: number } | null>();
    const resumed = async () => (await agent.generate({ resume: { interrupt: { id: "i", threadId: "t" }, value: 1 } }, { outputSchema: z.literal(["a", 1]) })).output;
    expectTypeOf<Awaited<ReturnType<typeof resumed>>>().toEqualTypeOf<"a" | 1 | null>();
    const untyped = async () => (await agent.generate("…")).output;
    expectTypeOf<Awaited<ReturnType<typeof untyped>>>().toEqualTypeOf<JsonValue | null>();
    // @ts-expect-error the wire field is not a client option
    void agent.generate("…", { outputJsonSchema: {} });
  }
});

test("an output that fails the outputSchema rejects with InvalidResponse", async () => {
  const fetcher = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ status: "completed", output: { n: "three" } }))
    .mockResolvedValueOnce(sse(state("completed", { n: "four" })));
  const agent = new BeavoryClient({ baseURL: "http://test", fetch: fetcher }).getAgent("a");
  await expect(agent.generate("count", { outputSchema: count })).rejects.toMatchObject({ name: "BeavoryClientError", code: "InvalidResponse" });
  const stream = await agent.stream("count", { outputSchema: count });
  await expect((async () => { for await (const _ of stream); })()).rejects.toMatchObject({ name: "BeavoryClientError", code: "InvalidResponse" });
});

test("an outputSchema JSON Schema cannot represent is rejected before any request", async () => {
  const fetcher = vi.fn<typeof fetch>();
  const client = new BeavoryClient({ baseURL: "http://test", fetch: fetcher });
  const outputSchema = z.object({ at: z.date() });
  for (const call of [() => client.getAgent("a").generate("hi", { outputSchema }), () => client.getAgent("a").sessions.get("s").followUp("hi", { outputSchema })])
    await expect(call()).rejects.toMatchObject({ name: "BeavoryClientError", code: "InvalidConfiguration", message: expect.stringContaining("outputSchema") });
  expect(fetcher).not.toHaveBeenCalled();
});

test("a string format the server checks is sent without its pattern, which the server refuses", async () => {
  const fetcher = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ status: "cancelled", output: null }));
  const agent = new BeavoryClient({ baseURL: "http://test", fetch: fetcher }).getAgent("a");
  await agent.generate("go", {
    outputSchema: z.object({
      email: z.email(), id: z.uuid(), at: z.iso.datetime(), date: z.iso.date(), code: z.string().regex(/^a+$/), prefixed: z.string().startsWith("x"),
    })
  });
  const { properties } = JSON.parse(String(fetcher.mock.calls[0]![1]!.body)).options.outputJsonSchema;
  expect(properties).toMatchObject({ email: { format: "email" }, id: { format: "uuid" }, at: { format: "date-time" }, date: { format: "date" } });
  for (const name of ["email", "id", "at", "date"]) expect(properties[name], name).not.toHaveProperty("pattern");
  // A pattern without a format is the developer's regular expression: it is sent, and the server refuses it.
  expect(properties.code).toEqual({ type: "string", pattern: "^a+$" });
  // A format the server does not check keeps its pattern, so the server refuses it before the model is asked without it.
  expect(properties.prefixed).toEqual({ type: "string", format: "starts_with", pattern: "^x.*" });
});
