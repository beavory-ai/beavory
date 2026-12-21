import { afterEach, expect, test } from "vitest";
import { Agent, Controller } from "@tessar/core";
import { ScriptedProvider } from "@tessar/core/testing";
import { RuntimeRegistry } from "../src/runtime/runtime-registry.js";
import { SessionRegistry } from "../src/runtime/session-registry.js";
import { start } from "./helpers.js";

let runtime: RuntimeRegistry;
let server: { shutdown(): Promise<void> } | undefined;
afterEach(async () => { await runtime?.dispose(); await server?.shutdown(); server = undefined; });
test("coalesces restoration and keeps one live Session until explicit close", async () => {
  const controller = new Controller({ id: crypto.randomUUID(), agent: new Agent({ id: crypto.randomUUID(), model: new ScriptedProvider([]) }) });
  runtime = new RuntimeRegistry({ controllers: [controller] });
  await controller.initialize();
  const original = await controller.createSession();
  const id = original.id;
  await original.dispose();
  const sessions = new SessionRegistry(runtime);
  const [a, b] = await Promise.all([sessions.get(controller.id, id), sessions.get(controller.id, id)]);
  expect(a).toBe(b);
  const thread = await a.thread.create();
  expect((await sessions.get(controller.id, id)).thread.getId()).toBe(thread.id);
  await sessions.close(controller.id, id);
  const restored = await sessions.get(controller.id, id);
  expect(restored).not.toBe(a);
  expect(restored.thread.getId()).toBe(thread.id);
});

test("PUT model takes { model, modelOptions } and rejects the old { modelId, options } body", async () => {
  const agent = new Agent({ id: crypto.randomUUID(), model: new ScriptedProvider([]) });
  const host = await start({ controllers: [new Controller({ id: agent.id, agent })] }); server = host.server;
  const { data: session } = await host.request(`/api/agents/${agent.id}/sessions`, "POST", {});
  const path = `/api/agents/${agent.id}/sessions/${session.id}/model`;
  const { data: [model] } = await host.request(path + "s");
  expect(await host.request(path, "PUT", { model: model.id, modelOptions: { temperature: 0 } })).toEqual({ status: 204, data: null });
  expect((await host.request(path)).data).toMatchObject({ id: model.id, options: { temperature: 0 } });
  for (const body of [{ modelId: model.id }, { modelId: model.id, options: {} }, {}, { model: "" }, { model: { providerId: "p" } }, { model: model.id, modelOptions: [] }])
    expect(await host.request(path, "PUT", body), JSON.stringify(body)).toMatchObject({ status: 400, data: { error: { code: "InvalidRequest" } } });
});
