import { afterEach, expect, test } from "vitest";
import { Hono } from "hono";
import { Agent, Controller, AssistantMessage, MessageCodec, createTool } from "@beavory/core";
import { z } from "zod";
import { MockModel } from "@beavory/core/testing";
import { Beavory } from "../src/index.js";
import { BeavoryServer } from "../src/framework/hono.js";

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });
const agent = () => new Agent({ id: crypto.randomUUID(), model: new MockModel([{ text: "answer" }]) });

test("multiple independent Agents run without registering or creating Controllers", async () => {
  const researcher = agent(), coder = agent();
  const beavory = new Beavory({ agents: [researcher, coder] });
  cleanup.push(() => beavory.shutdown());
  expect(beavory.getAgent(researcher.id)).toBe(researcher);
  expect(beavory.getAgent(coder.id)).toBe(coder);
  expect(() => beavory.getController(researcher.id)).toThrow(expect.objectContaining({ code: "ControllerNotFound" }));
  const app = new Hono(), server = new BeavoryServer({ app, beavory });
  cleanup.push(() => server.shutdown()); await server.init();
  const listed = await (await app.request("/api/agents")).json();
  expect(listed.map((item: { id: string }) => item.id)).toEqual([researcher.id, coder.id]);
  expect(listed.map((item: { links: object }) => item.links)).toEqual([{}, {}]);
  const sessions = await app.request(`/api/agents/${researcher.id}/sessions`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
  expect(sessions.status).toBe(404);
  expect((await sessions.json()).error).toMatchObject({ code: "SessionsNotSupported", message: expect.stringContaining(researcher.id) });
  expect((await app.request(`/api/agents/${researcher.id}/records/notes`)).status).toBe(404);
  for (const value of [researcher, coder]) {
    const response = await app.request(`/api/agents/${value.id}/generate`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ input: "hello" }),
    });
    expect(response.status).toBe(200);
    expect((await response.json()).status).toBe("completed");
  }
  await beavory.shutdown();
  await expect(researcher.generate("closed")).rejects.toMatchObject({ code: "Disposed" });
  await expect(coder.generate("closed")).rejects.toMatchObject({ code: "Disposed" });
});

test("explicit Controllers and independent Agents share lookup without changing core ownership", async () => {
  const researcher = agent(), assistant = agent();
  const support = new Controller({ id: crypto.randomUUID(), agent: assistant });
  const beavory = new Beavory({ agents: [researcher], controllers: [support] });
  cleanup.push(() => beavory.shutdown());
  expect(beavory.getAgent(assistant.id)).toBe(assistant);
  expect(beavory.getAgent(researcher.id)).toBe(researcher);
  expect(beavory.getController(support.id)).toBe(support);
  const app = new Hono(), server = new BeavoryServer({ app, beavory });
  cleanup.push(() => server.shutdown()); await server.init();
  const descriptor = await (await app.request(`/api/agents/${assistant.id}`)).json();
  expect(descriptor.links).toEqual({ sessions: `/api/agents/${assistant.id}/sessions` });
  expect(descriptor).not.toHaveProperty("controllerId");
  expect(await (await app.request(`/api/agents/${researcher.id}`)).json()).toMatchObject({ links: {} });
  const session = await support.createSession(); await session.thread.create();
  await session.followUp("hello");
  await expect.poll(() => session.isIdle()).toBe(true);
  expect(session.state.get().status).toBe("completed");
});

test("registering an Agent again through either array fails without disposing caller instances", async () => {
  const assistant = agent();
  const controller = new Controller({ id: crypto.randomUUID(), agent: assistant });
  cleanup.push(() => controller.dispose());
  expect(() => new Beavory({ agents: [assistant], controllers: [controller] })).toThrow();
  expect(() => new Beavory({ controllers: [controller, controller] })).toThrow();
  await controller.initialize();
  expect(controller.isReady()).toBe(true);
});

test("Agents registered by Controller plugins are not automatically exposed by Beavory", async () => {
  const assistant = agent(), researcher = agent();
  const controller = new Controller({
    id: crypto.randomUUID(), agent: assistant,
    plugins: [{ id: "subagents", setup(context) { context.agent.register(researcher); } }],
  });
  const beavory = new Beavory({ controllers: [controller] }); cleanup.push(() => beavory.shutdown());
  const app = new Hono(), server = new BeavoryServer({ app, beavory });
  cleanup.push(() => server.shutdown()); await server.init();
  expect(() => beavory.getAgent(researcher.id)).toThrow(expect.objectContaining({ code: "AgentNotFound" }));
  expect((await app.request(`/api/agents/${researcher.id}`)).status).toBe(404);
  expect((await researcher.generate("plugin delegation")).status).toBe("completed");
});

test("independent Agent HTTP streaming retains suspension and resume without a Controller", async () => {
  const ask = createTool({
    payloadSchema: z.json(),
    name: "ask", description: "Ask", inputSchema: z.object({}), responseSchema: z.string(),
    execute: (_, context) => context.suspend({ question: "Choose" }),
  });
  const model = new MockModel([{
    response: {
      message: MessageCodec.encode(new AssistantMessage([
        { type: "tool-call", toolName: "ask", toolCallId: "call", arguments: {} },
      ]))
    }
  }, { text: "resumed" }]);
  const assistant = new Agent({ id: crypto.randomUUID(), model, tools: { ask } });
  const beavory = new Beavory({ agents: [assistant] }); cleanup.push(() => beavory.shutdown());
  const app = new Hono(), server = new BeavoryServer({ app, beavory });
  cleanup.push(() => server.shutdown()); await server.init();
  const post = (path: string, body: unknown) => app.request(`/api/agents/${assistant.id}/${path}`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  });
  const frames = (text: string) => text.split("\n").filter(line => line.startsWith("data: ")).map(line => JSON.parse(line.slice(6)));
  const suspended = frames(await (await post("stream", { input: "ask" })).text()).at(-1)!;
  expect(suspended.payload.state.status).toBe("suspended");
  expect(suspended.controllerId).toBeUndefined();
  const resumed = frames(await (await post("stream", {
    resume: { interrupt: { id: suspended.payload.state.interrupt.id, threadId: suspended.threadId }, value: "chosen" },
  })).text()).at(-1)!;
  expect(resumed.payload.state.status).toBe("completed");
  expect(JSON.stringify(resumed.payload.state.messages)).toContain("resumed");
  expect(model.calls).toHaveLength(2);
});
