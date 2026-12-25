import Database from "libsql";
import { stream as streamHooks, message as messageHooks } from "@beavory/core";
import { z } from "zod";
import { createLibsqlBackend } from "@beavory/libsql";
import { existsSync, writeFileSync } from "node:fs";
import { setTimeout } from "node:timers/promises";
import { MockModel } from "@beavory/core/testing";
import { Agent, Controller, defineTool } from "@beavory/core";
import { appendFileSync } from "node:fs";
const filename = process.argv[2]!, participant = process.argv[3]!;
const database = new Database(filename);
database.exec("PRAGMA busy_timeout=5000");
const backend = await createLibsqlBackend({ database });
if (participant.startsWith("crash-")) {
  // Same ids as the parent test's MockRuntime, so it recovers this execution.
  const agent = new Agent({ id: "test-agent", model: new MockModel([{ toolCalls: [{ name: "write", input: {} }] }]) });
  const controller = new Controller({
    id: "test-controller", agent, plugins: [
      { id: "test-storage", setup(beavory) { beavory.storage.register(backend); } },
      { id: "tools", setup(beavory) { beavory.tools.register(defineTool({ name: "write", description: "write", inputSchema: z.object({}), execute: async () => { appendFileSync(filename + ".effects", "write\n"); if (participant === "crash-tool-dispatch") process.exit(0); return "done"; } })); } },
      {
        id: "crash-observer", setup(beavory) {
          beavory.hook(streamHooks.started, event => { writeFileSync(filename + ".execution", JSON.stringify({ threadId: event.threadId, streamId: event.streamId })); });
          beavory.hook(messageHooks.committed, event => { if (participant === "crash-model-result" && event.payload.message.role === "assistant") process.exit(0); });
        }
      }
    ]
  });
  await controller.initialize();
  for await (const _event of agent.stream("write"));
  throw Error("Expected crash boundary was not reached");
}
writeFileSync(filename + "." + participant + ".ready", "ready");
const deadline = Date.now() + 10000;
while (!existsSync(filename + ".a.ready") || !existsSync(filename + ".b.ready")) {
  if (Date.now() > deadline) throw Error("Other process did not become ready");
  await setTimeout(10);
}
let result: unknown;
try {
  const lease = await backend.ownership.acquire({ threadId: "race-thread", ownerToken: "same-controller/" + participant, ttlMs: 60000 });
  result = { ok: true, lease };
} catch (error) { result = { ok: false, code: (error as { code?: string }).code }; }
writeFileSync(filename + "." + participant + ".result", JSON.stringify(result));
await backend.close();
database.close();
