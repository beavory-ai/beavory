import { expect, it } from "vitest";
import { z } from "zod";
import { BeavoryClient } from "@beavory/client";
import { Agent, Controller, createTool } from "@beavory/core";
import { MockModel } from "@beavory/core/testing";
import { Beavory } from "@beavory/server";
import { stillThere, toolsOf } from "../src/lib/agent-tools";

const work = (name: string) => createTool({ name, description: name, inputSchema: z.object({}), execute: () => "done" });

it("knows the tools of plugins, and forgets those of a plugin that is off", async () => {
  const agent = new Agent({ id: "assistant", model: new MockModel([]), tools: { own: work("own") } });
  const host = await new Beavory({
    agents: [new Agent({ id: "alone", model: new MockModel([]), tools: { own: work("own") } })],
    controllers: [new Controller({ id: "main", agent, plugins: [{ id: "guard", setup: context => context.tools.register(work("check")) }] })],
  }).listen(0);
  try {
    const client = new BeavoryClient({ baseURL: host.url }), [assistant, alone] = await Promise.all(["assistant", "alone"].map(id => client.getAgent(id).info()));
    expect((await toolsOf(client, assistant!)).map(({ name, plugin }) => [name, plugin])).toEqual([["own", undefined], ["check", "guard"]]);
    expect(await stillThere(client, assistant!, ["check", "own"])).toEqual(["check", "own"]);
    await client.getAgent("assistant").plugins.detach("guard");
    expect(await stillThere(client, assistant!, ["check", "own"])).toEqual(["own"]);
    expect((await toolsOf(client, alone!)).map(({ name }) => name)).toEqual(["own"]);
  } finally { await host.shutdown(); }
});
