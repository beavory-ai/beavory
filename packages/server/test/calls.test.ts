import { afterEach, expect, test } from "vitest";
import { z } from "zod";
import { Agent, defineTool } from "@beavory/core";
import { MockModel } from "@beavory/core/testing";
import { END, Graph, MemoryGraphStore, last } from "@beavory/graph";
import { HttpCalls } from "../src/runtime/calls.js";
import { start } from "./helpers.js";

let host: Awaited<ReturnType<typeof start>> | undefined;
afterEach(async () => { await host?.server.shutdown(); host = undefined; });

/** An Agent and a graph whose tool or node waits until it is aborted. */
async function waiting() {
  const running = { agent: Promise.withResolvers<void>(), graph: Promise.withResolvers<void>() };
  const untilAborted = (signal: AbortSignal) => new Promise<never>((_, reject) => signal.addEventListener("abort", () => reject(signal.reason)));
  const wait = defineTool({ name: "wait", description: "Wait", inputSchema: z.object({}), execute: (_input, { signal }) => { running.agent.resolve(); return untilAborted(signal); } });
  const agent = new Agent({ id: "a", model: new MockModel([{ toolCalls: [{ name: "wait", input: {} }] }]), tools: { wait } });
  const graph = new Graph({ id: "g", state: { v: last(z.number().optional()) } }).node("n", (_state, ctx) => { running.graph.resolve(); return untilAborted(ctx.signal); }).edge("n", END).start("n");
  host = await start({ agents: [agent], graphs: [{ graph, store: new MemoryGraphStore() }] });
  const post = async (path: string, body: object) => {
    const response = await fetch(host!.url + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    return { status: response.status, data: response.status === 204 ? null : await response.json() as any };
  };
  return { running, post };
}

test("the call abort route stops only the call with that id, in its scope and at its own path; once over, it is unknown", async () => {
  const { running, post } = await waiting();
  const scope = { team: "a" };
  for (const [path, start, kind] of [["/api/agents/a", "/generate", "agent"], ["/api/graphs/g", "/run", "graph"]] as const) {
    const abort = (body: object, callId = "c1", at: string = path) => post(`${at}/calls/${callId}/abort`, body);
    expect(await abort({})).toMatchObject({ status: 404, data: { error: { code: "NotFound" } } });
    const call = post(path + start, { input: kind === "agent" ? "hi" : {}, options: { scope }, callId: "c1" });
    await running[kind].promise;
    expect((await abort({}, "c2")).status).toBe(404);
    expect((await abort({}, "c1", kind === "agent" ? "/api/graphs/g" : "/api/agents/a")).status).toBe(404);
    expect((await abort({ scope: { team: "b" } })).status).toBe(404);
    expect((await abort({ reason: "a\0b" })).status).toBe(400);
    expect((await abort({ reason: 1 })).status).toBe(400);
    expect(await post(path + start, { input: kind === "agent" ? "hi" : {}, callId: "c1" })).toMatchObject({ status: 409, data: { error: { code: "RegistrationConflict" } } });
    expect((await abort({ reason: "left", scope })).status).toBe(204);
    expect(await call).toMatchObject({ status: 200, data: { status: "cancelled", reason: "left" } });
    expect((await abort({ scope })).status).toBe(404);
    for (const callId of [1, "", "."]) expect((await post(path + start, { input: "hi", callId })).status).toBe(400);
  }
});

test("an abort before new input has started waits for it; one of a call that ends first is dropped, and no call is kept", async () => {
  const calls = new HttpCalls(), open = (calls as unknown as { open: Map<string, unknown> }).open;
  const input = calls.start("a", "new", undefined, false), aborting = calls.abort("a", "new", "stop", undefined);
  await Promise.resolve();
  expect(input.signal.aborted).toBe(false);
  input.started();
  expect(await aborting).toBe(true);
  expect(input.signal.reason).toBe("stop");
  const ended = calls.start("a", "ended", undefined, false), late = calls.abort("a", "ended", "stop", undefined);
  ended.end();
  expect(await late).toBe(true);
  // A call without an id cannot be aborted and is not kept.
  calls.start("a", undefined, undefined, false);
  input.end();
  expect(open.size).toBe(0);
});
