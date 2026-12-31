import { expect, it } from "vitest";
import { z } from "zod";
import { BeavoryClient } from "@beavory/client";
import { Agent, createTool } from "@beavory/core";
import { MockModel } from "@beavory/core/testing";
import { defineNodeInterruption, END, Graph, last } from "@beavory/graph";
import { MemoryGraphStore } from "../../packages/graph/src/memory-store.js";
import { stored } from "../../packages/graph/test/stored.js";
import { Beavory } from "@beavory/server";
import { failedNodeOf, followed, NO_RUN, storedProgress, type GraphProgress } from "../src/lib/graph-progress";
import { recordedModelRequest } from "../src/lib/model-request";
import { graphTrace } from "../src/lib/trace-tree";

const shape = ({ status, nodes }: GraphProgress) => ({ status, nodes: Object.fromEntries([...nodes].map(([name, node]) => [name, [node.status, node.updates.map(({ update }) => update)]])) });

it("shows the same run whether it is followed or read from storage", async () => {
  const legal = defineNodeInterruption({ id: "legal", version: 1, responseSchema: z.boolean(), resolve: ok => ({ legal: ok }) });
  const store = new MemoryGraphStore();
  const graph = new Graph({ id: "article", state: { title: last(z.string()), draft: last(z.string().optional()), legal: last(z.boolean().optional()) } })
    .node("write", ({ title }) => ({ draft: title + "!" })).node("legal", (_state, context) => context.suspend(legal))
    .node("publish", ({ legal }) => { if (!legal) throw new Error("not allowed"); return {}; })
    .interruption(legal).start("write").edge("write", "legal").edge("legal", "publish").edge("publish", END);
  const host = await new Beavory({ graphs: [stored(graph, store)] }).listen(0);
  try {
    const client = new BeavoryClient({ baseURL: host.url }).getGraph("article");
    const read = async (runId: string, failedNode?: string) => { const run = client.runs.get(runId); return storedProgress(await run.info(), (await run.steps()).items, [], failedNode); };
    let live = NO_RUN;
    const seen: string[] = [], follow = async (input: Parameters<typeof client.stream>[0]) => {
      const stream = await client.stream(input);
      for await (const event of stream) { live = followed(live, event); seen.push([...live.nodes].filter(([, node]) => node.status === "running").map(([name]) => name).join()); }
      return stream.runId;
    };
    const runId = await follow({ title: "Mice" });
    expect(seen).toEqual(expect.arrayContaining(["write", "legal"]));
    expect(shape(live)).toEqual({ status: "suspended", nodes: { write: ["done", [{ draft: "Mice!" }]], legal: ["waiting", []] } });
    expect(shape(await read(runId))).toEqual(shape(live));
    await follow({ resume: { runId, answers: [{ interrupt: { id: live.run.interrupts[0]!.id }, value: false }] } });
    expect(shape(live)).toMatchObject({ status: "failed", nodes: { write: ["done", [{ draft: "Mice!" }]], legal: ["done", [{ legal: false }]], publish: ["failed", []] } });
    expect(failedNodeOf(live)).toBe("publish");
    expect(shape(await read(runId, "publish"))).toEqual(shape(live));
    // Storage alone knows that it failed, not where.
    expect(failedNodeOf(await read(runId))).toBeUndefined();
  } finally { await host.shutdown(); }
});

it("shows what the agent of a node did, live and from storage, with the messages each model call was given", async () => {
  const tool = createTool({ name: "search", description: "Search", inputSchema: z.object({}), execute: () => "found" });
  const agent = new Agent({ id: "playground-writer", instructions: "Write.", model: new MockModel([{ toolCalls: [{ name: "search", input: {} }] }, { text: "Mice!" }]), tools: { search: tool } });
  const graph = new Graph({ id: "article", state: { title: last(z.string()), draft: last(z.string().optional()) } })
    .node("write", async ({ title }, { signal }) => ({ draft: (await agent.generate(title, { signal })).text })).start("write").edge("write", END);
  const host = await new Beavory({ graphs: [graph] }).listen(0);
  try {
    const client = new BeavoryClient({ baseURL: host.url }).getGraph("article"), stream = await client.stream({ title: "Mice" });
    let live = NO_RUN;
    const during = new Set<string>();
    for await (const event of stream) { live = followed(live, event); if (live.nodes.get("write")?.status === "running") during.add(graphTrace("article", live).children[0]!.children[0]?.children.map(({ name }) => name).join() ?? ""); }
    expect([...during]).toContain("mock-model,search");
    const run = client.runs.get(stream.runId), stored = storedProgress(await run.info(), (await run.steps()).items, (await run.agents()).items);
    expect(stored.agents).toEqual(live.agents.map(agent => ({ ...agent, graphId: "article", runId: stream.runId })));
    const [work] = graphTrace("article", stored).children[0]!.children, calls = work!.children;
    expect(calls.map(({ name, status }) => [name, status])).toEqual([["mock-model", "succeeded"], ["search", "succeeded"], ["mock-model", "succeeded"]]);
    const given = calls.flatMap(({ source }) => source.kind === "model" ? [recordedModelRequest(source.run, source.record)!] : []);
    expect(given.map(({ messages }) => messages.map(({ role }) => role))).toEqual([["user"], ["user", "assistant", "tool"]]);
    expect(given[0]).toMatchObject({ instructions: [{ from: "agent", content: "Write." }], tools: [{ name: "search" }] });
    const waiting = { ...await run.info(), status: "suspended", interrupts: [] } as unknown as Parameters<typeof storedProgress>[0];
    expect(graphTrace("article", storedProgress(waiting, [], stored.agents)).children).toMatchObject([{ name: "write", status: "done", children: [{ name: "playground-writer" }] }]);
    // A step that failed is not a step of the run, but its agent's work is there.
    const failed = graphTrace("article", { ...stored, status: "failed", nodes: new Map(), states: new Map() });
    expect(failed.children).toMatchObject([{ name: "write", status: "", children: [{ name: "playground-writer" }] }]);
  } finally { await host.shutdown(); }
});
