import { afterEach, expect, it, vi } from "vitest";
import { Agent, Controller, createTool, HumanMessage, MessageCodec } from "@beavory/core";
import { MockModel, type MockModelScript } from "@beavory/core/testing";
import { BeavoryClient } from "@beavory/client";
import { defineScorer, Evals, MemoryEvalStore } from "@beavory/evals";
import { Beavory } from "@beavory/server";
import { z } from "zod";
import { startServer } from "../../packages/server/test/helpers.js";

let host: Awaited<ReturnType<typeof startServer>> | undefined;
afterEach(async () => { await host?.shutdown(); host = undefined; });

it("the client runs, answers and compares experiments as Evals does", async () => {
  const run: MockModelScript[] = [{ toolCalls: [{ name: "refund", input: { order: 1 } }] }, { text: "Refunded" }];
  const refund = createTool({ name: "refund", description: "Refund", inputSchema: z.object({ order: z.number() }), execute: (): string => { throw new Error("must not run"); } });
  const agent = new Agent({ id: "evals-client", model: new MockModel([...run, ...run, ...run]), tools: { refund } });
  const evals = new Evals({ store: new MemoryEvalStore(), agents: [agent] });
  host = await startServer(new Beavory({ agents: [agent], evals }));
  const { evals: remote } = new BeavoryClient({ baseURL: host.url });
  const json = (value: unknown) => JSON.parse(JSON.stringify(value));
  const ended = (id: string, status: string) => vi.waitFor(async () => {
    const experiment = await remote.experiments.get(id);
    expect(experiment.status).toBe(status);
    return experiment;
  });

  const dataset = await remote.datasets.create({ agentId: agent.id, description: "Refunds" });
  expect(dataset).toEqual(await evals.datasets.get(dataset.id));
  const input = [MessageCodec.encode(new HumanMessage("Refund order 1"))];
  const created = await remote.cases.create({ datasetId: dataset.id, input, expected: { includes: ["refunded"] } });
  // What was read can be sent back.
  const changed = await remote.cases.update(created.id, { expected: { ...created.expected, calls: [{ tool: "refund" }] } });
  expect(changed).toEqual(json(await evals.cases.get(created.id)));

  const first = await remote.experiments.start({ datasetId: dataset.id });
  await ended(first.id, "waiting");
  const { items: [waiting] } = await remote.experiments.results(first.id, { status: "waiting" });
  const asked = waiting!.waitingFor[0]!;
  if (asked.kind !== "tool") throw new Error("Expected a tool");
  await remote.experiments.answer(first.id, { resultId: waiting!.id, answers: [{ tool: asked.tool, arguments: asked.arguments, output: "ok" }] });
  expect(await ended(first.id, "completed")).toEqual(json(await evals.experiments.get(first.id)));

  const second = await remote.experiments.start({ datasetId: dataset.id });
  expect((await ended(second.id, "completed")).summary).toMatchObject({ total: 1, passed: 1 });
  expect(await remote.experiments.compare(first.id, second.id)).toEqual(json(await evals.experiments.compare(first.id, second.id)));
  expect((await remote.experiments.list({ datasetId: dataset.id })).items.map(({ id }) => id)).toEqual([second.id, first.id]);

  await expect(remote.datasets.delete(dataset.id)).rejects.toMatchObject({ status: 409, remote: { code: "EvalConflict" } });
  await remote.experiments.delete(first.id);
  await remote.experiments.delete(second.id);
  await remote.datasets.delete(dataset.id);
  await expect(remote.cases.get(created.id)).rejects.toMatchObject({ status: 404 });
});

it("the client rates a run and reads its scores as Evals does", async () => {
  const agent = new Agent({ id: "evals-monitor-client", model: new MockModel([{ text: "Hi" }]) });
  const controller = new Controller({ id: "evals-monitor-desk", agent });
  const evals = new Evals({ store: new MemoryEvalStore(), agents: [agent], scorers: [defineScorer({ id: "short", min: 0.5, score: ({ text }) => text.length < 10 })] });
  host = await startServer(new Beavory({ controllers: [controller], evals }));
  const { evals: remote } = new BeavoryClient({ baseURL: host.url }), agentId = agent.id;
  const { streamId } = await agent.generate("Hello");
  expect(await remote.feedback.create({ streamId, score: 0, comment: "Curt" })).toEqual((await evals.monitor.scores({ agentId })).items[0]);
  await evals.monitor.run({ agentId, scorers: ["short"], since: "2020-01-01" });
  expect((await remote.monitor.scores({ agentId, scorer: null })).items).toMatchObject([{ reason: "Curt", passed: false }]);
  expect(await remote.monitor.scores({ agentId })).toEqual(await evals.monitor.scores({ agentId }));
  expect(await remote.monitor.summary({ agentId })).toEqual(await evals.monitor.summary({ agentId }));
  await remote.monitor.delete({ streamId });
  expect((await remote.monitor.scores({ agentId })).items).toEqual([]);
});
