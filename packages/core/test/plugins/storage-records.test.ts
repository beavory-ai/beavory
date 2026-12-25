import { expect, it } from "vitest";
import { z } from "zod";
import { Agent, Controller, defineRecord, ready, type PluginContext } from "../../src/index.js";
import { MockModel } from "../../src/testing/mock-model.js";

const audit = defineRecord({ namespace: "audit", schema: z.unknown() });

it("exposes the selected record backend to plugins after readiness without an execution", async () => {
  let storage!: PluginContext["storage"];
  const controller = new Controller({
    id: "records-controller",
    agent: new Agent({ id: "records-agent", model: new MockModel([]) }),
    plugins: [{
      id: "records-consumer",
      async setup(beavory) {
        storage = beavory.storage;
        storage.records.define(audit);
        await expect(storage.records.append(audit, { data: "too early" })).rejects.toMatchObject({ code: "ControllerNotReady" });
        beavory.hook(ready, async () => {
          await storage.records.append(audit, { id: "ready", data: { ready: true } });
        });
      },
    }],
  });
  try {
    await controller.initialize();
    expect((await storage.records.get(audit, "ready"))?.data).toEqual({ ready: true });
    expect((await storage.records.list(audit)).items).toHaveLength(1);
    expect((await controller.listSessions()).items).toEqual([]);
  } finally { await controller.dispose(); }
  await expect(storage.records.list(audit)).rejects.toMatchObject({ code: "ControllerNotReady" });
});
