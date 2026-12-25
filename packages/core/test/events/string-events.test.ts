import {
  tool as toolHooks,
  stream as streamHooks,
} from "../../src/events/type.js";
import { expect, it } from "vitest";

import { PluginHost } from "../../src/plugins/host.js";
import type { Plugin } from "../../src/plugins/context.js";
import { MockRuntime } from "../../src/testing/mock-runtime.js";
import { setTimeout as delay } from "node:timers/promises";

it("timestamps a notification once before delivering it to multiple hooks", async () => {
  const seen: string[] = [];
  const h = await MockRuntime.create({
    plugins: [{
      id: "clock", setup(beavory) {
        beavory.hook("ready", async (event) => { seen.push(event.timestamp!); await delay(10); });
        beavory.hook("ready", (event) => { seen.push(event.timestamp!); });
        beavory.hook("thread.started", (event) => { seen.push(event.timestamp!); });
      }
    }]
  });
  try {
    await h.controller.createSession({ threadId: "clock-thread" });
    expect(seen.every((value) => typeof value === "string" && Number.isFinite(Date.parse(value)))).toBe(true);
    expect(seen[0]).toBe(seen[1]);
  } finally { await h.dispose(); }
});

it("delivers an admission error with matching identity and timestamp to hooks and iterator", async () => {
  const errors: { timestamp?: string; streamId?: string | null; code: string }[] = [];
  const h = await MockRuntime.create({
    modelScripts: [{ text: "ok" }], plugins: [{
      id: "errors", setup(beavory) {
        beavory.hook("stream.error", (event) => { errors.push({ timestamp: event.timestamp, streamId: event.streamId, code: event.payload.error.code }); });
      }
    }]
  });
  try {
    await h.collect(h.agent.stream("one", { id: "fixed" }));
    await delay(10);
    const stream = h.agent.stream("two", { id: "fixed" });
    const seen = [];
    for await (const event of stream) if (event.type === "stream.error") seen.push(event);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toEqual({ timestamp: seen[0]!.timestamp, streamId: "fixed", code: "RegistrationConflict" });
  } finally { await h.dispose(); }
});
it("uses string constants and a version-free plugin with beavory.hook", async () => {
  expect(toolHooks.before).toBe("tool.before");
  const seen: string[] = [];
  const plugin: Plugin = {
    id: "plain",
    setup(beavory) {
      beavory.hook(streamHooks.started, (event) => {
        seen.push(event.type);
      });
    },
  };
  const host = new PluginHost();
  await host.initialize([plugin]);
  await host.dispatch(streamHooks.started, {
    model: { providerId: "p", modelId: "m" },
    checkpointId: "c",
    startedAt: new Date().toISOString(),
    structuredOutput: null,
  });
  expect(seen).toEqual(["stream.started"]);
  await host.dispose();
});
