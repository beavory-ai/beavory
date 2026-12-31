import { afterEach, expect, it, vi } from "vitest";
import { z } from "zod";
import { Agent, Controller, createTool, defineInterruption, ToolDecision, tool, turn, type Plugin } from "@beavory/core";
import { MockModel } from "@beavory/core/testing";
import { Beavory, type ServerOptions } from "../src/index.js";

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => { vi.restoreAllMocks(); for (const close of cleanup.splice(0)) await close(); });
const work = (name: string) => createTool({ name, description: name + " it", inputSchema: z.object({}), execute: () => "done" });
const ask = defineInterruption({ id: "ask", version: 1, responseSchema: z.boolean(), resolve: () => ToolDecision.allow() });
const guard = (extra: Partial<Plugin> = {}): Plugin => ({
  id: "team:guard", version: 3, setup(context) {
    context.tools.register(work("check"));
    context.interruptions.register(ask);
    context.hook(tool.before, () => ToolDecision.deny("Not today")); context.hook(turn.end, () => { });
  }, ...extra,
});
const PATH = "/api/agents/a/plugins", GUARD = PATH + "/team%3Aguard";

async function serve({ plugins = [guard()], server, model = new MockModel([]) }: { plugins?: Plugin[]; server?: ServerOptions; model?: MockModel } = {}) {
  const controller = new Controller({ id: "c", agent: new Agent({ id: "a", model, tools: { refund: work("refund") } }), plugins });
  const host = await new Beavory({ controllers: [controller], agents: [new Agent({ id: "alone", model: new MockModel([]) })], server }).listen(0);
  cleanup.push(() => host.shutdown());
  const call = async (path: string, method = "GET", body: unknown = method === "POST" ? {} : undefined) => {
    const response = await fetch(host.url + path, { method, ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }) });
    return { status: response.status, data: response.status === 204 ? null : await response.json() as any };
  };
  return { controller, call };
}

it("lists the plugins of an Agent before its first run, without the server's own", async () => {
  const { call } = await serve();
  expect(await call(PATH)).toEqual({
    status: 200, data: [{
      id: "team:guard", version: 3, attached: true,
      tools: [expect.objectContaining({ name: "check", description: "check it", inputJsonSchema: expect.any(Object) })],
      hooks: [{ event: "tool.before", kind: "decision" }, { event: "turn.end", kind: "notification" }],
      capabilities: [{ kind: "tool", id: "check" }, { kind: "interruption", id: "ask" }],
    }],
  });
});

it("a detached plugin stays listed, no longer acts, and acts again once attached", async () => {
  const turnOf = [{ toolCalls: [{ name: "refund", input: {} }] }, { text: "ok" }];
  const { call } = await serve({ model: new MockModel([...turnOf, ...turnOf, ...turnOf]) });
  const refund = async () => (await call("/api/agents/a/generate", "POST", { input: "refund" })).data.tools[0].status;
  expect(await refund()).toBe("denied");
  expect((await call(GUARD + "/detach", "POST")).status).toBe(204);
  expect((await call(GUARD + "/detach", "POST")).status).toBe(204);
  expect((await call(PATH)).data).toMatchObject([{ id: "team:guard", attached: false, tools: [{ name: "check" }] }]);
  expect(await refund()).toBe("succeeded");
  expect((await call(GUARD + "/attach", "POST")).status).toBe(204);
  expect((await call(GUARD + "/attach", "POST")).status).toBe(204);
  expect((await call(PATH)).data).toMatchObject([{ id: "team:guard", attached: true }]);
  expect(await refund()).toBe("denied");
});

it("requests at the same time are taken one after the other", async () => {
  let setups = 0;
  const { call } = await serve({ plugins: [guard({ setup() { setups++; } })] });
  const statuses = await Promise.all([call(GUARD + "/detach", "POST"), call(GUARD + "/attach", "POST"), call(GUARD + "/attach", "POST")]);
  expect(statuses.map(({ status }) => status)).toEqual([204, 204, 204]);
  expect((await call(PATH)).data).toMatchObject([{ attached: true }]);
  expect(setups).toBeLessThanOrEqual(2);
});

it("a plugin that cannot be set up again stays detached and says why", async () => {
  vi.spyOn(console, "error").mockImplementation(() => { });
  let setups = 0;
  const { call } = await serve({ plugins: [guard({ setup() { if (setups++) throw new Error("The port is taken"); } })] });
  await call(GUARD + "/detach", "POST");
  expect(await call(GUARD + "/attach", "POST")).toMatchObject({ status: 500, data: { error: { message: "The port is taken" } } });
  expect((await call(PATH)).data).toMatchObject([{ attached: false }]);
});

it("does not know other plugins, and an Agent without a Controller has none", async () => {
  const { call, controller } = await serve();
  for (const id of ["other", "beavory.server.observer"]) for (const action of ["attach", "detach"])
    expect((await call(`${PATH}/${id}/${action}`, "POST")).status).toBe(404);
  expect(await call("/api/agents/alone/plugins")).toMatchObject({ status: 404, data: { error: { code: "SessionsNotSupported" } } });
  // What the application itself detached is not the server's to attach.
  await controller.plugins.detach("team:guard");
  expect((await call(PATH)).data).toEqual([]);
  expect((await call(GUARD + "/attach", "POST")).status).toBe(404);
});

it("with auth, callers may read the plugins but not change them, unless managePlugins allows it", async () => {
  const auth = { provider: { authenticate: () => ({ id: "u" }) } };
  const closed = await serve({ server: { auth } });
  expect((await closed.call(PATH)).status).toBe(200);
  for (const action of ["attach", "detach"])
    expect(await closed.call(`${GUARD}/${action}`, "POST")).toMatchObject({ status: 403, data: { error: { message: expect.stringContaining("managePlugins") } } });
  expect((await closed.call(PATH)).data).toMatchObject([{ attached: true }]);
  for (const [server, status] of [[{ managePlugins: false }, 403], [{ auth, managePlugins: true }, 204]] as const) {
    // An Agent ID is used once at a time.
    await cleanup.pop()!();
    expect((await (await serve({ server })).call(GUARD + "/detach", "POST")).status).toBe(status);
  }
  expect(() => new Beavory({ agents: [new Agent({ id: "x", model: new MockModel([]) })], server: { managePlugins: "yes" as never } })).toThrow("managePlugins");
});
