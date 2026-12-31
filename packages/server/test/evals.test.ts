import { Agent, BeavoryError, Controller, createTool } from "@beavory/core";

import { MockModel, type MockModelScript } from "@beavory/core/testing";
import { defineScorer, Evals, type EvalsOptions } from "@beavory/evals";
import { MemoryEvalStore } from "../../evals/src/memory-store.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { Beavory, type ServerOptions } from "../src/index.js";
import { startServer } from "./helpers.js";

let ids = 0;
let hosts: { shutdown(): Promise<void> }[] = [];
afterEach(async () => { await Promise.all(hosts.map((host) => host.shutdown())); hosts = []; });
const refund = () => createTool({ name: "refund", description: "Refund", inputSchema: z.object({ order: z.number() }), execute: (): string => { throw new Error("must not run"); } });
const agentOf = (scripts: MockModelScript[], id = `served-${++ids}`) => new Agent({ id, model: new MockModel(scripts), tools: { refund: refund() } }) as unknown as Agent<any, any, any>;
const hello = (count = 1) => Array.from({ length: count }, (): MockModelScript => ({ text: "Hello" }));
async function serve({ agent = agentOf(hello(8)), controller, server, store: given, ...options }: Partial<EvalsOptions> & { store?: MemoryEvalStore; agent?: Agent<any, any, any>; controller?: Controller<any>; server?: ServerOptions<any> } = {}) {
  const store = given ?? new MemoryEvalStore(), evals = new Evals({ storage: { evals: async () => store }, agents: [agent], ...options });
  const beavory = new Beavory({ ...(controller ? { controllers: [controller] } : { agents: [agent] }), evals, server });
  const host = await startServer(beavory);
  hosts.push(host);
  const call = async (path: string, method = "GET", body?: unknown, user?: string) => {
    const response = await fetch(host.url + "/api/evals" + path, {
      method, headers: { ...(body === undefined ? {} : { "content-type": "application/json" }), ...(user ? { "x-user": user } : {}) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: response.status, data: response.status === 204 ? null : await response.json() };
  };
  const ended = (id: string, status: string, user?: string) => vi.waitFor(async () => {
    const { data } = await call(`/experiments/${id}`, "GET", undefined, user);
    expect(data.status).toBe(status);
    return data;
  });
  return { ...host, beavory, evals, store, agent, call, ended };
}
const error = (code: string) => ({ error: expect.objectContaining({ code }) });

describe("registration", () => {
  const invalid = expect.objectContaining({ code: "InvalidConfiguration" });
  it("takes Evals whose agents this Beavory serves", () => {
    const agent = agentOf([]), evals = new Evals({ agents: [agent] });
    expect(() => new Beavory({ agents: [agent], evals })).not.toThrow();
    expect(() => new Beavory({ agents: [agentOf([])], evals })).toThrow(invalid);
    expect(() => new Beavory({ agents: [agent], evals: {} as never })).toThrow(invalid);
    expect(() => new Beavory({ agents: [agent], evals: [evals] as never })).toThrow(invalid);
  });
  it("answers 404 without evals", async () => {
    const host = await startServer(new Beavory({ agents: [agentOf([])] }));
    hosts.push(host);
    expect((await fetch(host.url + "/api/evals/datasets")).status).toBe(404);
  });
});

describe("routes", () => {
  it("lists the scorers without their code", async () => {
    const { call, evals } = await serve({ scorers: [defineScorer({ id: "short", min: 0.5, score: () => 1 })] });
    expect(await call("/scorers")).toEqual({ status: 200, data: [{ id: "short", min: 0.5, judge: null }] });
    expect((await call("/scorers")).data).toEqual(await evals.scorers.list());
    expect((await call("/scorers?limit=1")).status).toBe(400);
  });

  it("creates, reads, changes and deletes datasets", async () => {
    const { call, agent, evals } = await serve();
    const { status, data } = await call("/datasets", "POST", { id: "d/1", agentId: agent.id, description: null, scorers: [], scope: { team: "a" } });
    expect([status, data]).toEqual([201, await evals.datasets.get("d/1")]);
    expect(await call("/datasets/d%2F1?scope=" + encodeURIComponent('{"team":"a"}'))).toEqual({ status: 200, data });
    expect(await call("/datasets/d%2F1?scope=" + encodeURIComponent('{"team":"b"}'))).toEqual({ status: 404, data: error("NotFound") });
    expect((await call(`/datasets?agentId=${agent.id}&limit=1`)).data).toEqual({ items: [data], nextCursor: null });
    expect((await call("/datasets?agentId=other")).data.items).toEqual([]);
    expect((await call("/datasets/d%2F1", "PATCH", { description: "Refunds", scope: { team: "a" } })).data).toMatchObject({ description: "Refunds" });
    expect(await call("/datasets/d%2F1", "PATCH", { description: "x", scope: { team: "b" } })).toEqual({ status: 404, data: error("EvalDatasetNotFound") });
    expect((await call("/datasets", "POST", { id: "d/1", agentId: agent.id })).status).toBe(409);
    expect((await call("/datasets/d%2F1", "DELETE")).status).toBe(204);
    expect((await call("/datasets/d%2F1", "DELETE")).status).toBe(404);
  });

  it("creates, reads, changes and deletes cases", async () => {
    const { call, agent, evals } = await serve();
    await evals.datasets.create({ id: "d", agentId: agent.id });
    const content = { input: "Refund 1", context: null, metadata: { from: "mail" }, toolResults: [{ tool: "refund", anyArguments: true, output: "ok" }], expected: { includes: ["ok"] } };
    const { status, data } = await call("/datasets/d/cases", "POST", { id: "c", ...content });
    expect([status, data]).toEqual([201, await evals.cases.get("c")]);
    expect((await call("/cases/c")).data).toEqual(data);
    expect((await call("/datasets/d/cases?limit=5")).data).toEqual({ items: [data], nextCursor: null });
    expect((await call("/cases/c", "PATCH", { expected: { excludes: ["no"] }, context: null })).data).toMatchObject({ expected: { excludes: ["no"] }, input: "Refund 1" });
    expect(await call("/datasets/none/cases", "POST", { input: "x" })).toEqual({ status: 404, data: error("EvalDatasetNotFound") });
    expect((await call("/cases/c", "DELETE")).status).toBe(204);
    expect((await call("/cases/c")).status).toBe(404);
  });

  it("refuses malformed requests", async () => {
    const { call, agent, evals } = await serve();
    await evals.datasets.create({ id: "d", agentId: agent.id });
    await evals.cases.create({ id: "c", datasetId: "d", input: "x" });
    for (const [path, method, body] of [
      ["/datasets", "POST", {}], ["/datasets", "POST", { agentId: "unknown" }], ["/datasets", "POST", { agentId: agent.id, id: ".." }], ["/datasets", "POST", { agentId: agent.id, scope: "a" }],
      ["/datasets", "POST", { agentId: agent.id, realTools: ["refund"] }], ["/datasets", "POST", { agentId: agent.id, scorers: "polite" }],
      ["/datasets/d/cases", "POST", { input: "" }], ["/datasets/d/cases", "POST", { input: "x", id: "." }], ["/datasets/d/cases", "POST", { input: "x", datasetId: "e" }],
      ["/datasets/d/cases/from-run", "POST", {}], ["/datasets/d/cases/from-run", "POST", { streamId: 1 }],
      ["/cases/c", "PATCH", { input: null }], ["/cases/c", "PATCH", { id: "e" }],
      ["/datasets/d/experiments", "POST", { repeat: "2" }], ["/datasets/d/experiments", "POST", { repeat: 1e9 }], ["/datasets/d/experiments", "POST", { concurrency: 0 }],
      ["/datasets/d/experiments", "POST", { model: 5 }], ["/datasets/d/experiments", "POST", { instructions: 5 }], ["/datasets/d/experiments", "POST", { instructions: { sections: null } }], ["/datasets/d/experiments", "POST", { modelOptions: "x" }], ["/datasets/d/experiments", "POST", { realTools: ["refund"] }],
      ["/datasets?status=x", "GET", undefined], ["/cases/c?limit=1", "GET", undefined],
    ] as [string, string, unknown][]) expect((await call(path, method, body)).status, `${method} ${path} ${JSON.stringify(body)}`).toBe(400);
    expect((await evals.experiments.list({ datasetId: "d" })).items).toEqual([]);
  });

  it("starts an experiment, answers at once and keeps running it", async () => {
    let open!: () => void;
    const { call, agent, evals, ended } = await serve({ agent: agentOf([{ text: "Hello", gate: new Promise((done) => { open = done; }) }, { text: "Hello" }]) });
    await evals.datasets.create({ id: "d", agentId: agent.id });
    await evals.cases.create({ datasetId: "d", input: "x", expected: { includes: ["bye"] } });
    const { status, data } = await call("/datasets/d/experiments", "POST", { repeat: 2, concurrency: 1, instructions: "Apologise first." });
    expect(data.instructions).toEqual({ sections: [{ id: "default", content: "Apologise first." }] });
    expect([status, data]).toMatchObject([201, { status: "running", datasetId: "d", repeat: 2 }]);
    open();
    const done = await ended(data.id, "completed");
    expect(done.summary).toMatchObject({ total: 2, failed: 2 });
    expect((await call("/datasets/d/experiments")).data).toEqual({ items: [done], nextCursor: null });
    const results = (await call(`/experiments/${data.id}/results?status=failed&limit=1`)).data;
    expect(results).toMatchObject({ items: [{ status: "failed", text: "Hello" }], nextCursor: expect.any(String) });
    expect((await call(`/experiments/${data.id}/results?status=passed`)).data.items).toEqual([]);
    expect((await call(`/experiments/${data.id}/results?status=nope`)).status).toBe(400);
    expect((await call(`/experiments/none/results`)).status).toBe(404);
    expect(await call("/datasets/d", "DELETE")).toEqual({ status: 409, data: error("EvalConflict") });
    expect((await call(`/experiments/${data.id}`, "DELETE")).status).toBe(204);
    expect((await call(`/experiments/${data.id}`)).status).toBe(404);
  });

  it("answers a waiting result, and compares two experiments", async () => {
    const asks: MockModelScript[] = [{ toolCalls: [{ name: "refund", input: { order: 1 } }] }, { text: "Done" }];
    const { call, agent, evals, ended } = await serve({ agent: agentOf([...asks, ...asks]) });
    await evals.datasets.create({ id: "d", agentId: agent.id });
    await evals.cases.create({ id: "c", datasetId: "d", input: "x" });
    const { data: first } = await call("/datasets/d/experiments", "POST", {});
    await ended(first.id, "waiting");
    const [waiting] = (await call(`/experiments/${first.id}/results`)).data.items;
    expect(waiting.waitingFor).toEqual([{ kind: "tool", tool: "refund", arguments: { order: 1 } }]);
    const answers = [{ tool: "refund", arguments: { order: 1 }, output: "ok" }];
    expect(await call(`/experiments/${first.id}/answer`, "POST", { resultId: "none", answers })).toEqual({ status: 404, data: error("EvalResultNotFound") });
    expect((await call(`/experiments/${first.id}/answer`, "POST", { answers })).status).toBe(400);
    expect((await call(`/experiments/${first.id}/answer`, "POST", { resultId: waiting.id, answers: [] })).status).toBe(400);
    expect(await call(`/experiments/${first.id}/answer`, "POST", { resultId: waiting.id, answers })).toMatchObject({ status: 200, data: { id: first.id, status: "running" } });
    await ended(first.id, "completed");
    expect(await call(`/experiments/${first.id}/continue`, "POST", {})).toEqual({ status: 409, data: error("EvalConflict") });
    const { data: second } = await call("/datasets/d/experiments", "POST", {});
    await ended(second.id, "completed");
    const path = `/experiments/${second.id}/compare`;
    expect((await call(`${path}?baselineId=${first.id}`)).data).toEqual(JSON.parse(JSON.stringify(await evals.experiments.compare(first.id, second.id))));
    expect((await call(path)).status).toBe(400);
    expect((await call(`${path}?baselineId=none`)).status).toBe(404);
  });

  it("cancels an experiment and answers with it", async () => {
    const { call, agent, evals } = await serve({ agent: agentOf([{ text: "Hello", gate: new Promise(() => { }) }]) });
    await evals.datasets.create({ id: "d", agentId: agent.id });
    await evals.cases.create({ datasetId: "d", input: "x" });
    const { data } = await call("/datasets/d/experiments", "POST", {});
    expect(await call(`/experiments/${data.id}/cancel`, "POST", {})).toMatchObject({ status: 200, data: { id: data.id, status: "cancelled" } });
  });

  it("makes a case from a stored run of a Controller's agent", async () => {
    const agent = agentOf([{ text: "Hello" }]), controller = new Controller({ id: `c-${agent.id}`, agent });
    const { call, evals } = await serve({ agent, controller });
    const { streamId } = await agent.generate("Where is it?", { scope: { team: "a" } });
    await evals.datasets.create({ id: "d", agentId: agent.id, scope: { team: "a" } });
    expect(await call("/datasets/d/cases/from-run", "POST", { streamId, scope: { team: "a" } })).toMatchObject({ status: 201, data: { datasetId: "d", expected: {} } });
    expect((await call("/datasets/d/cases/from-run", "POST", { streamId: "none" })).status).toBe(404);
  });

  it("sends errors without their text with exposeErrors: false", async () => {
    const broken = defineScorer({ id: "broken", score: () => { throw new Error("password=hunter2"); } });
    const { call, agent, evals, ended, store } = await serve({ scorers: [broken], server: { exposeErrors: false } });
    await evals.datasets.create({ id: "d", agentId: agent.id, scorers: ["broken"] });
    await evals.cases.create({ datasetId: "d", input: "x" });
    const { data } = await call("/datasets/d/experiments", "POST", {});
    await ended(data.id, "completed");
    const { data: page } = await call(`/experiments/${data.id}/results`);
    expect(page.items[0]).toMatchObject({ status: "error", error: { message: "Runtime request failed" } });
    expect(JSON.stringify(page)).not.toContain("hunter2");

    await evals.cases.create({ datasetId: "d", input: "y" });
    vi.spyOn(store, "getCase").mockRejectedValue(new BeavoryError("Oops", "postgres://user:hunter2@db"));
    const { data: failing } = await call("/datasets/d/experiments", "POST", {});
    const failed = await ended(failing.id, "failed");
    expect(failed.error).toMatchObject({ code: "Oops", message: "Runtime request failed" });
    expect(JSON.stringify((await call("/datasets/d/experiments")).data)).not.toContain("hunter2");
  });
});

it("keeps each signed-in user to their own scope on every route", async () => {
  const auth = {
    provider: { authenticate: (request: Request) => { const id = request.headers.get("x-user"); return id ? { id } : null; } },
    scope: (user: { id: string }) => ({ userId: user.id }),
  };
  const { call, agent, ended } = await serve({ server: { auth } });
  expect((await call("/datasets")).status).toBe(401);
  expect((await call("/datasets", "POST", { id: "d", agentId: agent.id, scope: { project: "p" } }, "ann")).data.scope).toEqual({ userId: "ann", project: "p" });
  expect((await call("/datasets", "POST", { agentId: agent.id, scope: { userId: "ann" } }, "bob")).status).toBe(403);
  await call("/datasets/d/cases", "POST", { id: "c", input: "x" }, "ann");
  const { data: experiment } = await call("/datasets/d/experiments", "POST", {}, "ann");
  await ended(experiment.id, "completed", "ann");
  const [result] = (await call(`/experiments/${experiment.id}/results`, "GET", undefined, "ann")).data.items;
  const x = `/experiments/${experiment.id}`;
  for (const [path, method, body] of [
    ["/datasets/d", "GET"], ["/datasets/d", "PATCH", { description: "mine" }], ["/datasets/d", "DELETE"],
    ["/datasets/d/cases", "POST", { input: "x" }], ["/datasets/d/cases/from-run", "POST", { streamId: "s" }], ["/datasets/d/experiments", "POST", {}],
    ["/cases/c", "GET"], ["/cases/c", "PATCH", { input: "y" }], ["/cases/c", "DELETE"],
    [x, "GET"], [`${x}/results`, "GET"], [`${x}/compare?baselineId=${experiment.id}`, "GET"], [`${x}/continue`, "POST", {}], [`${x}/cancel`, "POST", {}],
    [`${x}/answer`, "POST", { resultId: result.id, answers: [{ tool: "refund", anyArguments: true, output: 1 }] }], [x, "DELETE"],
  ] as [string, string, unknown?][]) expect((await call(path, method, body, "bob")).status, `${method} ${path}`).toBe(404);
  for (const path of ["/datasets", "/datasets/d/cases", "/datasets/d/experiments"]) expect((await call(path, "GET", undefined, "bob")).data.items, path).toEqual([]);
  expect((await call("/datasets/d", "GET", undefined, "ann")).data.description).toBeNull();
});

it("takes feedback and shows scores, each user's own", async () => {
  const agent = agentOf(hello(2)), controller = new Controller({ id: `desk-${ids}`, agent });
  const auth = {
    provider: { authenticate: (request: Request) => { const id = request.headers.get("x-user"); return id ? { id } : null; } },
    scope: (user: { id: string }) => ({ userId: user.id }),
  };
  const broken = defineScorer({ id: "broken", score: () => { throw new Error("password hunter2"); } });
  const { call, evals } = await serve({ agent, controller, server: { auth, exposeErrors: false }, scorers: [broken] });
  const { streamId } = await agent.generate("Hi", { scope: { userId: "ann" } });
  expect((await call("/feedback", "POST", { streamId, score: 0 })).status).toBe(401);
  expect(await call("/feedback", "POST", { streamId, score: 0 }, "bob")).toEqual({ status: 404, data: error("StreamNotFound") });
  expect(await call("/feedback", "POST", { streamId, score: 0, comment: "Wrong" }, "ann")).toMatchObject({ status: 201, data: { scorer: null, passed: false, reason: "Wrong", scope: { userId: "ann" } } });
  for (const wrong of [{}, { streamId }, { streamId, score: 2 }, { streamId, score: 1, comment: "x".repeat(2001) }, { streamId, score: 1, agentId: agent.id }])
    expect((await call("/feedback", "POST", wrong, "ann")).status, JSON.stringify(wrong).slice(0, 80)).toBe(400);
  for (let pass = 0; pass < 3; pass++) await evals.monitor.run({ agentId: agent.id, scorers: ["broken"], since: "2020-01-01" });
  const of = `?agentId=${agent.id}`;
  const { data } = await call(`/scores${of}`, "GET", undefined, "ann");
  expect(data.items).toHaveLength(2);
  expect(JSON.stringify(data)).not.toContain("hunter2");
  expect((await call(`/scores${of}&scorer=`, "GET", undefined, "ann")).data.items).toMatchObject([{ scorer: null }]);
  expect((await call(`/scores${of}&scorer=broken&streamId=${streamId}`, "GET", undefined, "ann")).data.items).toMatchObject([{ scorer: "broken", score: null }]);
  expect((await call(`/scores${of}&passed=true`, "GET", undefined, "ann")).data.items).toEqual([]);
  expect((await call(`/scores${of}&passed=false&limit=1`, "GET", undefined, "ann")).data).toMatchObject({ items: [{ scorer: null }], nextCursor: null });
  expect((await call(`/scores/summary${of}&since=2020-01-01`, "GET", undefined, "ann")).data).toMatchObject([{ scorer: null, failed: 1 }, { scorer: "broken", errors: 1 }]);
  for (const path of ["/scores", "/scores/summary", `/scores${of}&passed=maybe`, `/scores/summary${of}&since=soon`]) expect((await call(path, "GET", undefined, "ann")).status, path).toBe(400);
  for (const path of [`/scores${of}`, `/scores/summary${of}`]) expect(JSON.stringify((await call(path, "GET", undefined, "bob")).data)).not.toContain("broken");
  expect((await call(`/scores/${streamId}`, "DELETE", undefined, "bob")).status).toBe(404);
  expect((await call(`/scores/${streamId}`, "DELETE", undefined, "ann")).status).toBe(204);
  expect((await call(`/scores${of}`, "GET", undefined, "ann")).data.items).toEqual([]);
});

it("bounds a page of results and of cases, which may be large", async () => {
  const { call, agent, evals, ended } = await serve({ agent: agentOf(hello(21)) });
  await evals.datasets.create({ id: "d", agentId: agent.id });
  for (let i = 0; i < 21; i++) await evals.cases.create({ datasetId: "d", input: "x" });
  const { data } = await call("/datasets/d/experiments", "POST", {});
  await ended(data.id, "completed");
  for (const path of ["/datasets/d/cases", `/experiments/${data.id}/results`]) for (const query of ["", "?limit=200"]) {
    const { items, nextCursor } = (await call(path + query)).data;
    expect([items.length, typeof nextCursor], path + query).toEqual([20, "string"]);
  }
});

it("with exposeErrors: false hides the text of a real tool's error, but not that of a saved one", async () => {
  const agent = agentOf([{ toolCalls: [{ name: "refund", input: { order: 1 } }] }, { text: "Sorry" }, { toolCalls: [{ name: "refund", input: { order: 1 } }] }, { text: "Sorry" }]);
  const store = new MemoryEvalStore(), real = await serve({ store, agent, realTools: { [agent.id]: ["refund"] }, server: { exposeErrors: false } });
  await real.evals.datasets.create({ id: "d", agentId: agent.id });
  await real.evals.cases.create({ datasetId: "d", input: "x", toolResults: [{ tool: "refund", anyArguments: true, error: "Out of stock" }] });
  const { data } = await real.call("/datasets/d/experiments", "POST", {});
  await real.ended(data.id, "completed");
  expect((await real.call(`/experiments/${data.id}/results`)).data.items[0].tools).toMatchObject([{ status: "failed", real: true, error: "Runtime request failed" }]);
  const saved = await serve({ store, agent });
  const { data: second } = await saved.call("/datasets/d/experiments", "POST", {});
  await saved.ended(second.id, "completed");
  expect((await saved.call(`/experiments/${second.id}/results`)).data.items[0].tools).toMatchObject([{ status: "failed", real: false, error: "Out of stock" }]);
});

it("refuses a body nested too deep on every route", async () => {
  const { url, agent, evals } = await serve();
  await evals.datasets.create({ id: "d", agentId: agent.id });
  const nested = (depth: number) => `{"deep":${"[".repeat(depth)}${"]".repeat(depth)}}`;
  const post = async (path: string, body: string) => (await fetch(url + "/api" + path, { method: "POST", headers: { "content-type": "application/json" }, body })).status;
  expect(await post("/evals/datasets/d/cases", `{"input":"x","metadata":${nested(5000)}}`)).toBe(400);
  expect(await post("/evals/datasets/d/cases", `{"input":"x","metadata":${nested(100)}}`)).toBe(201);
  expect(await post(`/agents/${agent.id}/generate`, `{"input":"x","options":{"modelOptions":${nested(5000)}}}`)).toBe(400);
});

it("shutdown stops a running experiment so that it can continue at once, and leaves the store open", async () => {
  const store = new MemoryEvalStore(), close = vi.spyOn(store, "close"), id = `served-${++ids}`;
  const { call, evals, agent, beavory } = await serve({ store, agent: agentOf([{ text: "Hello", gate: new Promise(() => { }) }], id) });
  await evals.datasets.create({ id: "d", agentId: agent.id });
  await evals.cases.create({ datasetId: "d", input: "x" });
  const { data } = await call("/datasets/d/experiments", "POST", {});
  await beavory.shutdown();
  expect(await store.getExperiment(data.id)).toMatchObject({ status: "failed", error: { code: "Disposed" }, leaseExpiresAt: null });
  expect(close).not.toHaveBeenCalled();
});
