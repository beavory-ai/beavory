import { expect, it } from "vitest";
import { z } from "zod";
import { BeavoryClient } from "@beavory/client";
import { Agent, Controller, createTool, defineInterruption, ToolDecision, tool, turn, type PluginContext } from "@beavory/core";
import { MockModel } from "@beavory/core/testing";
import { Beavory } from "@beavory/server";
import { readPlugins } from "../src/lib/plugins";

const work = (name: string) => createTool({ name, description: name, inputSchema: z.object({}), execute: () => "done" });

it("tells the plugins of an agent from its newest run, also when it is not the only run of the chat", async () => {
  const ask = defineInterruption({ id: "ask", version: 1, responseSchema: z.boolean(), resolve: () => ToolDecision.allow() });
  const guard = {
    id: "team:guard", version: 3, setup(context: PluginContext) {
      context.tools.register(work("check"));
      context.interruptions.register(ask);
      context.hook(tool.before, () => { }); context.hook(tool.before, () => { }); context.hook(turn.end, () => { });
    },
  };
  const agent = new Agent({ id: "assistant", model: new MockModel([{ text: "one" }, { text: "two" }]), tools: { own: work("own") } });
  const host = await new Beavory({ controllers: [new Controller({ id: "main", agent, plugins: [guard] })] }).listen(0);
  try {
    const client = new BeavoryClient({ baseURL: host.url }).getAgent("assistant"), session = await client.sessions.create(), thread = await session.thread.create();
    for (const [index, text] of ["a", "b"].entries()) {
      await session.followUp(text);
      await expect.poll(async () => (await client.listStreams({ status: "completed" })).items.length).toBe(index + 1);
    }
    const [run] = (await client.listStreams({ limit: 1 })).items;
    expect(await readPlugins(thread, run!, { id: "assistant" })).toEqual([{
      id: "team:guard", version: 3, tools: ["check"], asks: ["ask"], others: [],
      hooks: [{ event: "tool.before", acts: true }, { event: "turn.end", acts: false }],
    }]);
  } finally { await host.shutdown(); }
});
