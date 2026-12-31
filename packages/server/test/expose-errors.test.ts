import { afterEach, expect, it, vi } from "vitest";
import { z } from "zod";
import { Agent, Controller, createTool } from "@beavory/core";
import { MockModel } from "@beavory/core/testing";
import { END, Graph, last } from "@beavory/graph";
import { Beavory } from "../src/index.js";

const HIDDEN = "Runtime request failed", SECRET = "connect ECONNREFUSED 10.0.0.7:5432";
const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => { vi.restoreAllMocks(); for (const close of cleanup.splice(0)) await close(); });

async function serve(server?: { exposeErrors?: boolean }) {
  const logged = vi.spyOn(console, "error").mockImplementation(() => { });
  const stock = createTool({ name: "stock", description: "Stock", inputSchema: z.object({}), execute: () => { throw new Error(SECRET); } });
  const model = () => new MockModel([{ toolCalls: [{ name: "stock", input: {} }] }, { error: new Error(SECRET) }] as never);
  const graph = new Graph({ id: "g", state: { n: last(z.number()) } }).node("only", () => { throw new Error(SECRET); }).start("only").edge("only", END);
  const host = await new Beavory({
    agents: [new Agent({ id: "alone", model: model(), tools: { stock } })], graphs: [graph],
    controllers: [new Controller({ id: "c", agent: new Agent({ id: "kept", model: model(), tools: { stock } }) })], server,
  }).listen(0);
  cleanup.push(() => host.shutdown());
  const call = async (path: string, body?: object) => {
    const response = await fetch(host.url + "/api" + path, body && { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const text = await response.text();
    return { status: response.status, text, data: response.headers.get("content-type")?.includes("json") ? JSON.parse(text) : null };
  };
  return { call, texts: () => logged.mock.calls.map(([error]) => error.details?.cause?.message ?? error.message) };
}

it("sends the text of every error by default, and logs what failed a run", async () => {
  const { call, texts } = await serve();
  const { data } = await call("/agents/alone/generate", { input: "x" });
  expect(data).toMatchObject({ status: "failed", error: { message: SECRET }, tools: [{ toolName: "stock", error: { message: SECRET } }] });
  expect(texts()).toEqual([SECRET, SECRET]);
  expect((await call("/graphs/g/run", { input: { n: 1 } })).text).toContain(SECRET);
  expect(texts()).toHaveLength(3);
});

it.each([true, false])("a stream and a Session say and log the same (exposeErrors: %s)", async exposeErrors => {
  const { call, texts } = await serve({ exposeErrors });
  const streamed = (await call("/agents/alone/stream", { input: "x" })).text;
  expect(texts()).toEqual([SECRET, SECRET]);
  const { data: session } = await call("/agents/kept/sessions", {});
  await call(`/agents/kept/sessions/${session.id}/threads`, {});
  await call(`/agents/kept/sessions/${session.id}/follow-up`, { input: "x" });
  await vi.waitFor(async () => expect((await call(`/agents/kept/sessions/${session.id}/state`)).data.error).not.toBeNull());
  const { text } = await call(`/agents/kept/sessions/${session.id}/state`);
  for (const sent of [streamed, text]) for (const [message, shown] of [[SECRET, exposeErrors], [HIDDEN, !exposeErrors]] as const)
    expect(sent.includes(`"message":"${message}"`)).toBe(shown);
  expect(texts()).toEqual([SECRET, SECRET, SECRET, SECRET]);
});

it("hides the text everywhere with exposeErrors: false, and still logs it", async () => {
  const { call, texts } = await serve({ exposeErrors: false });
  const run = await call("/agents/alone/generate", { input: "x" });
  expect(run.data).toMatchObject({ error: { message: HIDDEN }, tools: [{ error: { message: HIDDEN } }] });
  const graph = await call("/graphs/g/run", { input: { n: 1 } });
  // The model reads why a tool failed, so the conversation keeps it.
  expect(run.data.messages.at(-1).content).toEqual([{ type: "text", text: "Tool failed: " + SECRET }]);
  expect(run.text).not.toContain(`"message":"${SECRET}"`);
  expect(graph.text).not.toContain(SECRET);
  expect(texts()).toEqual([SECRET, SECRET, SECRET]);
});

it("refuses an exposeErrors that is not a boolean", () => {
  expect(() => new Beavory({ agents: [new Agent({ id: "a", model: new MockModel([]) })], server: { exposeErrors: "no" as never } })).toThrow("exposeErrors");
});
