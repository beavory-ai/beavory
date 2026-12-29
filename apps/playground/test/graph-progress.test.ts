import { expect, it } from "vitest";
import { z } from "zod";
import { BeavoryClient } from "@beavory/client";
import { defineNodeInterruption, END, Graph, last, MemoryGraphStore } from "@beavory/graph";
import { Beavory } from "@beavory/server";
import { failedNodeOf, followed, NO_RUN, storedProgress, type GraphProgress } from "../src/lib/graph-progress";

const shape = ({ status, nodes }: GraphProgress) => ({ status, nodes: Object.fromEntries([...nodes].map(([name, node]) => [name, [node.status, node.updates.map(({ update }) => update)]])) });

it("shows the same run whether it is followed or read from storage", async () => {
  const legal = defineNodeInterruption({ id: "legal", version: 1, responseSchema: z.boolean(), resolve: ok => ({ legal: ok }) });
  const store = new MemoryGraphStore();
  const graph = new Graph({ id: "article", state: { title: last(z.string()), draft: last(z.string().optional()), legal: last(z.boolean().optional()) } })
    .node("write", ({ title }) => ({ draft: title + "!" })).node("legal", (_state, context) => context.suspend(legal))
    .node("publish", ({ legal }) => { if (!legal) throw new Error("not allowed"); return {}; })
    .interruption(legal).start("write").edge("write", "legal").edge("legal", "publish").edge("publish", END);
  const host = await new Beavory({ graphs: [{ graph, store }] }).listen(0);
  try {
    const client = new BeavoryClient({ baseURL: host.url }).getGraph("article");
    const read = async (runId: string, failedNode?: string) => { const run = client.runs.get(runId); return storedProgress(await run.info(), (await run.steps()).items, failedNode); };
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
