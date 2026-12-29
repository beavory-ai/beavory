import { Hono } from "hono";
import { createAdaptorServer } from "@hono/node-server";
import { BeavoryServer } from "@beavory/server/hono";
import type { Server } from "node:http";
import Database from "libsql";
import { appendFileSync } from "node:fs";
import { z } from "zod";
import { Agent, Controller, AssistantMessage, MessageCodec, defineRecord, createTool, defineInterruption, ToolDecision, tool, turn } from "@beavory/core";
import { MockModel } from "@beavory/core/testing";
import { LibsqlStoragePlugin } from "@beavory/libsql";
import { Beavory } from "@beavory/server";

const database = process.env.BEAVORY_FIXTURE_DB ? new Database(process.env.BEAVORY_FIXTURE_DB) : undefined;
const model = new MockModel(process.env.BEAVORY_FIXTURE_SUSPEND && !process.env.BEAVORY_FIXTURE_RESUMED ? [{
  response: {
    message: MessageCodec.encode(new AssistantMessage([{ type: "tool-call", toolName: "work", toolCallId: "work-call", arguments: {} }])),
  }
}] : [{ text: process.env.BEAVORY_FIXTURE_ANSWER ?? "server fixture answer" }, { text: "second answer" }]);
const approval = defineInterruption({
  id: "continue", version: 1,
  responseSchema: z.boolean(),
  resolve: () => ToolDecision.allow(),
});
const notes = defineRecord({ namespace: "notes", schema: z.object({ saved: z.boolean() }) });
const controller = new Controller({
  id: "fixture", agent: new Agent({ id: "assistant", model }), records: [notes],
  plugins: process.env.BEAVORY_FIXTURE_FAIL ? [{ id: "failure", setup() { throw new Error("fixture initialization failure"); } }] :
    [...(database ? [new LibsqlStoragePlugin({ database })] : []), ...(process.env.BEAVORY_FIXTURE_SUSPEND ? [{
      id: "approval", setup(context: import("@beavory/core").PluginContext) {
        context.interruptions.register(approval);
        context.tools.register(createTool({
          name: "work", description: "Persist one effect", inputSchema: z.object({}),
          execute() { appendFileSync(process.env.BEAVORY_FIXTURE_EFFECT!, "effect\n"); return process.env.BEAVORY_FIXTURE_HANG ? new Promise<string>(() => { }) : "done"; }
        }));
        // "tool" asks before the tool runs, anything else after it.
        if (process.env.BEAVORY_FIXTURE_SUSPEND === "tool") context.hook(tool.before, (_event, execution) => execution.suspend(approval));
        else context.hook(turn.decision, (event, execution) => { if (event.payload.hadTools) return execution.suspend(approval); });
      },
    }] : [])],
});
const beavory = new Beavory({ controllers: [controller] });
const port = Number(process.env.BEAVORY_FIXTURE_PORT ?? 0);

const app = new Hono();
app.get("/calls", c => c.json({ count: model.calls.length }));
const adapter = new BeavoryServer({ app, beavory });
let listener: Server | undefined;
try {
  await adapter.init();
  listener = createAdaptorServer({ fetch: app.fetch, overrideGlobalObjects: false }) as Server;
  await new Promise<void>((resolve, reject) => {
    listener!.once("error", reject);
    listener!.listen(port, "127.0.0.1", resolve);
  });
  const address = listener.address();
  if (address && typeof address !== "string") console.log(`Beavory listening at http://127.0.0.1:${address.port}`);
} catch (error) {
  console.error(error); process.exitCode = 1;
  await adapter.shutdown(); await beavory.shutdown();
}
let closing = false;
async function close() {
  if (closing) return;
  closing = true;
  try {
    await adapter.shutdown();
    if (listener?.listening) await new Promise<void>((resolve, reject) => {
      listener!.close(error => error ? reject(error) : resolve()); listener!.closeAllConnections();
    });
    await beavory.shutdown();
  } finally { database?.close(); }
}
process.stdin.on("data", () => { void close(); });
process.stdin.on("end", () => { void close(); });
process.once("SIGTERM", () => { void close(); });
process.once("SIGINT", () => { void close(); });
