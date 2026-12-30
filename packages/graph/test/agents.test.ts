import { expect, it, vi } from "vitest";
import { z } from "zod";
import { Agent, Controller, createTool } from "@beavory/core";
import { MockModel } from "@beavory/core/testing";
import { applyAgentUpdate } from "../src/agent-runs.js";
import { defineNodeInterruption, END, Graph, last, type AgentRunEntry } from "../src/index.js";
import { MemoryGraphStore } from "../src/memory-store.js";
import { stored } from "./stored.js";

const search = (execute: () => string = () => "found") => createTool({ name: "search", description: "Search", inputSchema: z.object({ q: z.string() }), execute });
let agents = 0;
// An id belongs to one Agent of the process.
const writer = (script: object[], tool = search()) => new Agent({ id: `writer-${++agents}`, instructions: "Write.", model: new MockModel(script as never), tools: { search: tool } });
const CALLS = [{ toolCalls: [{ name: "search", input: { q: "mice" } }] }, { text: "Mice!" }];
const state = { title: last(z.string()), draft: last(z.string().optional()) };

it("stores the Agent a node ran with its calls and messages, and streams it while it runs", async () => {
  const agent = writer(CALLS), store = new MemoryGraphStore(), step = vi.spyOn(store, "step"), finish = vi.spyOn(store, "finish");
  const graph = new Graph({ id: "g", state }).node("write", async ({ title }, { signal }) => ({ draft: (await agent.generate(title, { signal })).text })).start("write").edge("write", END);
  let live: AgentRunEntry | undefined, ended = false;
  const statuses: string[] = [];
  for await (const event of stored(graph, store).stream({ title: "mice" }, { runId: "r" })) {
    if (event.type === "node.end") ended = true;
    if (event.type !== "node.agent") continue;
    expect([event.step, event.node, ended]).toEqual([0, "write", false]);
    live = applyAgentUpdate(live, event.step, event.node, event.agent);
    statuses.push(...event.agent.records.flatMap((entry) => entry.kind === "model_attempts" ? [entry.data.status] : []));
  }
  expect(statuses).toEqual(expect.arrayContaining(["running", "succeeded"]));
  const { items } = await store.agents("g", "r");
  expect(items).toEqual([{ graphId: "g", runId: "r", ...live }]);
  expect(items[0]).toMatchObject({
    step: 0, node: "write", agentId: agent.id, stored: false, request: { tools: ["search"] }, stream: { status: "completed" }, turns: [{ index: 0 }, { index: 1 }],
    modelAttempts: [{ status: "succeeded" }, { status: "succeeded" }], toolExecutions: [{ toolName: "search", arguments: { q: "mice" }, status: "succeeded" }],
  });
  expect(items[0]!.messages!.map(({ role }) => role)).toEqual(["user", "assistant", "tool", "assistant"]);
  // No write of its own: the step's carries it.
  expect([step.mock.calls.length, finish.mock.calls.length]).toEqual([1, 1]);
});

it("tells the Agents of two nodes in one step apart, and misses one called without the signal", async () => {
  const store = new MemoryGraphStore(), run = (text: string) => writer([{ text }]);
  const graph = new Graph({ id: "g", state })
    .node("a", async (_state, { signal }) => { await run("a").generate("x", { signal }); }).node("b", async (_state, { signal }) => { await run("b").generate("x", { signal }); })
    .node("c", async () => { await run("c").generate("x"); }).start(["a", "b", "c"]).edge("a", END).edge("b", END).edge("c", END);
  await stored(graph, store).run({ title: "t" }, { runId: "r" });
  const { items } = await store.agents("g", "r");
  expect(items.map(({ node, messages }) => [node, JSON.stringify(messages!.at(-1)!.content).includes(`"${node}"`)]).sort()).toEqual([["a", true], ["b", true]]);
});

it("keeps the Agents of a step that failed, asked a person or was cancelled, and of its retry", async () => {
  const store = new MemoryGraphStore(), approve = defineNodeInterruption({ id: "ok", version: 1, responseSchema: z.boolean(), resolve: () => ({}) });
  let fails = true;
  const graph = new Graph({ id: "g", state })
    .node("write", async (_state, ctx) => {
      await writer([{ text: "x" }]).generate("x", { signal: ctx.signal });
      if (fails) throw new Error("no");
      return ctx.suspend(approve);
    }).interruption(approve).start("write").edge("write", END);
  expect((await stored(graph, store).run({ title: "t" }, { runId: "r" })).status).toBe("failed");
  expect((await store.agents("g", "r")).items).toHaveLength(1);
  fails = false;
  const asked = await stored(graph, store).run({ recover: { runId: "r" } });
  expect(asked.status).toBe("suspended");
  expect((await store.agents("g", "r")).items).toHaveLength(2);
  await stored(graph, store).run({ resume: { runId: "r", answers: [{ interrupt: asked.interrupts[0]!, value: true }] } });
  expect((await store.agents("g", "r")).items.map(({ stream }) => stream.status)).toEqual(["completed", "completed"]);

  const control = new AbortController();
  const slow = writer(CALLS, search(() => { control.abort("enough"); return "found"; }));
  const cancelled = new Graph({ id: "c", state }).node("write", async (_state, { signal }) => { await slow.generate("x", { signal }); }).start("write").edge("write", END);
  expect((await stored(cancelled, store).run({ title: "t" }, { runId: "c", signal: control.signal })).status).toBe("cancelled");
  expect((await store.agents("c", "c")).items).toMatchObject([{ stream: { status: "cancelled" } }]);
});

it("links to an Agent that its Controller stores, without a second copy", async () => {
  const store = new MemoryGraphStore(), agent = writer(CALLS), controller = new Controller({ id: "writers", agent });
  await controller.initialize();
  let threadId = "";
  const graph = new Graph({ id: "g", state }).node("write", async (_state, { signal }) => { ({ threadId } = await agent.generate("x", { signal }));; }).start("write").edge("write", END);
  await stored(graph, store).run({ title: "t" }, { runId: "r" });
  expect((await store.agents("g", "r")).items).toMatchObject([
    { stored: true, request: null, messages: [], modelAttempts: [], toolExecutions: [], stream: { status: "completed", threadId } },
  ]);
  await controller.dispose();
});

it("keeps a run that is too large without its messages and tool data", async () => {
  const store = new MemoryGraphStore(), agent = writer(CALLS, search(() => "x".repeat(4_000_000)));
  const graph = new Graph({ id: "g", state }).node("write", async (_state, { signal }) => { await agent.generate("x", { signal }); }).start("write").edge("write", END);
  expect((await stored(graph, store).run({ title: "t" }, { runId: "r" })).status).toBe("completed");
  const { items } = await store.agents("g", "r");
  expect(items).toMatchObject([{ messages: null, request: null, modelAttempts: [{}, {}], toolExecutions: [{ toolName: "search", arguments: {}, result: null, output: null }] }]);
  expect(JSON.stringify(items).length).toBeLessThan(20_000);
});
