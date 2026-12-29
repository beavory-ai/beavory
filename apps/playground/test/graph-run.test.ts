import { expect, it } from "vitest";
import { z } from "zod";
import { BeavoryClient, type JsonValue } from "@beavory/client";
import { defineNodeInterruption, END, Graph, last, MemoryGraphStore } from "@beavory/graph";
import { Beavory } from "@beavory/server";
import { answerGraph } from "../src/lib/graph-run";

it("keeps the answers of two runs of one graph apart and sends each run its own", async () => {
  const ask = (key: "legal" | "finance") => defineNodeInterruption({ id: key, version: 1, responseSchema: z.boolean(), resolve: answer => ({ [key]: answer }) });
  const legal = ask("legal"), finance = ask("finance"), store = new MemoryGraphStore();
  const graph = new Graph({ id: "pay", state: { title: last(z.string()), legal: last(z.boolean().optional()), finance: last(z.boolean().optional()) } })
    .node("open", () => ({})).node("legal", (_state, context) => context.suspend(legal)).node("finance", (_state, context) => context.suspend(finance))
    .interruption(legal).interruption(finance).start("open").edge("open", "legal").edge("open", "finance").edge("legal", END).edge("finance", END);
  for (const title of ["a", "b"]) await graph.run({ title }, { store, runId: title });
  const host = await new Beavory({ graphs: [{ graph, store }] }).listen(0);
  try {
    const client = new BeavoryClient({ baseURL: host.url }), runs = client.getGraph("pay").runs, given = new Map<string, JsonValue>();
    const a = await runs.get("a").info(), b = await runs.get("b").info(), id = (node: string) => a.interrupts.find(interrupt => interrupt.node === node)!.id;
    expect(b.interrupts.map(interrupt => interrupt.id)).toEqual(a.interrupts.map(interrupt => interrupt.id));
    await answerGraph(client, given, a, id("legal"), true);
    await answerGraph(client, given, b, id("finance"), false);
    expect((await runs.get("b").info()).status).toBe("suspended");
    await answerGraph(client, given, b, id("legal"), false);
    await answerGraph(client, given, a, id("finance"), true);
    await expect.poll(async () => (await runs.get("b").info()).state).toMatchObject({ legal: false, finance: false });
    await expect.poll(async () => (await runs.get("a").info()).state).toMatchObject({ legal: true, finance: true });
    expect(given.size).toBe(0);
    await expect(answerGraph(client, new Map([...a.interrupts.map(interrupt => [JSON.stringify(["pay", "a", interrupt.id]), true] as const)]), a, id("legal"), true)).rejects.toMatchObject({ remote: { code: "GraphRunConflict" } });
  } finally { await host.shutdown(); }
});
