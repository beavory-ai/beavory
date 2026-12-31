import { expect, it } from "vitest";
import { z } from "zod";
import { BeavoryClient } from "@beavory/client";
import { Agent, context as contextHooks, Controller, createTool, type ModelRequest, type PluginContext } from "@beavory/core";
import { MockModel } from "@beavory/core/testing";
import { Beavory } from "@beavory/server";
import { readModelRequest } from "../src/lib/model-request";
import { readAll } from "../src/lib/read-all";

const work = (name: string) => createTool({ name, description: name, inputSchema: z.object({}), execute: () => "done" });

it("rebuilds what each model call was given, and names the plugins that may have changed it", async () => {
  const sent: ModelRequest[] = [];
  const editor = {
    id: "team:editor", version: 1, setup(context: PluginContext) {
      context.tools.register(work("check"));
      context.hook(contextHooks.prepare, ({ payload }) => { sent.push(payload); return payload; });
    },
  };
  const model = new MockModel([{ toolCalls: [{ name: "own", input: {} }] }, { text: "one" }, { text: "two" }, { text: "three" }]);
  const agent = new Agent({ id: "assistant", instructions: "Be short.", model, tools: { own: work("own") } });
  const host = await new Beavory({ controllers: [new Controller({ id: "main", agent, plugins: [editor] })] }).listen(0);
  try {
    const client = new BeavoryClient({ baseURL: host.url }).getAgent("assistant"), session = await client.sessions.create(), thread = await session.thread.create();
    for (const [index, text] of ["a", "b"].entries()) {
      await session.followUp(text);
      await expect.poll(async () => (await client.listStreams({ status: "completed" })).items.length).toBe(index + 1);
    }
    const calls = (await readAll(options => thread.listModelAttempts(options))).sort((a, b) => a.contextRevision - b.contextRevision);
    expect(calls).toHaveLength(3);
    for (const [index, call] of calls.entries()) {
      const view = await readModelRequest(thread, call, "assistant"), real = sent[index]!;
      expect(view?.messages).toEqual(real.messages);
      expect(view?.instructions).toEqual([{ from: "agent", id: "default", content: "Be short." }]);
      expect(view?.tools.map(({ name }) => name).sort()).toEqual(real.tools.map(({ name }) => name).sort());
      expect(view?.tools).toContainEqual({ name: "check", plugin: "team:editor" });
      expect(view?.tools).toContainEqual({ name: "own" });
      expect(view?.changedBy).toEqual(["team:editor"]);
    }
    await session.followUp("c", { disabledTools: ["check"] });
    await expect.poll(async () => (await client.listStreams({ status: "completed" })).items.length).toBe(3);
    const last = (await readAll(options => thread.listModelAttempts(options))).sort((a, b) => a.contextRevision - b.contextRevision).at(-1)!;
    expect((await readModelRequest(thread, last, "assistant"))?.tools).toEqual([{ name: "own" }]);
    expect(await readModelRequest(thread, { ...calls[0]!, turnId: "another" }, "assistant")).toBeNull();
  } finally { await host.shutdown(); }
});
