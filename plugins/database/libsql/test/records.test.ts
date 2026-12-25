import { createTestDatabase } from "./database-fixture.js";
import { removeSqliteTestDirectory as rm } from "../../../../tests/helpers/sqlite-cleanup.js";
import { expect, it } from "vitest";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { Agent, Controller, defineRecord, type PluginContext } from "@beavory/core";
import { MockModel } from "@beavory/core/testing";
import { createLibsqlBackend, LibsqlStoragePlugin } from "../src/index.js";

it("uses the SQLite backend through plugin record access and persists across reopen", async () => {
  const path = await mkdtemp(join(tmpdir(), "beavory-records-"));
  const filename = join(path, "state.db");
  let storage!: PluginContext["storage"];
  const decisions = defineRecord({ namespace: "decisions", schema: z.object({ answer: z.string() }) });
  const controller = new Controller({
    id: "sqlite-records-controller",
    agent: new Agent({ id: "sqlite-records-agent", model: new MockModel([]) }),
    plugins: [
      { id: "consumer-first", setup(beavory) { storage = beavory.storage; storage.records.define(decisions); } },
      new LibsqlStoragePlugin({ database: createTestDatabase(filename) }),
    ],
  });
  try {
    await controller.initialize();
    await storage.records.append(decisions, { id: "saved", scope: { userId: "a" }, data: { answer: "allow" } });
  } finally { await controller.dispose(); }
  const reopened = await createLibsqlBackend({ database: createTestDatabase(filename) });
  try {
    expect((await reopened.records.get("decisions", "saved", { scope: { userId: "a" } }))?.data).toEqual({ answer: "allow" });
    expect(await reopened.threads.list()).toEqual([]);
  } finally {
    await reopened.close();
    await rm(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
