import { BeavoryError, createTool, stream, type JsonValue, type Scope, type Session } from "@beavory/core";
import type { MockModelScript } from "@beavory/core/testing";
import type { Sandbox } from "@beavory/sandbox";
import { beforeEach, expect, it, vi } from "vitest";
import { z } from "zod";
import { MockRuntime } from "../../../packages/core/src/testing/mock-runtime.js";
import { spawnNode } from "../src/host-process.js";
import { CodeModePlugin, createRunCode } from "../src/index.js";

let opened: { user: string; sandbox: Sandbox }[];
beforeEach(() => { opened = []; });

function userSandbox(user: string, overrides: Partial<Sandbox> = {}): Sandbox {
  const sandbox: Sandbox = {
    isolation: "process", location: "local", root: "/", hostRoot: "/",
    start: vi.fn(async () => { }),
    spawn: vi.fn(async (_file, options) => spawnNode(options!.args!)),
    close: vi.fn(async () => { }),
    ...overrides,
  };
  opened.push({ user, sandbox });
  return sandbox;
}
const double = createTool({ name: "double", description: "Double", inputSchema: z.object({ n: z.number() }), execute: ({ n }) => n * 2 });
const tools = { math: [double] };
const plugin = (overrides?: Partial<Sandbox>) => new CodeModePlugin({ tools, sandbox: ({ scope }) => userSandbox(String(scope.userId), overrides) });
const script = (code: string): MockModelScript => ({ toolCalls: [{ name: "codemode", input: { code } }] });
const run = [script("return await math.double({ n: 2 });"), { text: "ok" }];

async function runs(codeMode: CodeModePlugin, modelScripts: MockModelScript[], work: (harness: MockRuntime) => Promise<void>) {
  const harness = await MockRuntime.create({ plugins: [codeMode], modelScripts });
  try { await work(harness); } finally { await harness.dispose(); }
}
async function session(harness: MockRuntime, scope?: Scope) {
  const created = await harness.controller.createSession(scope && { scope });
  await created.thread.create();
  return created;
}
async function say(to: Session) {
  const ended = Promise.withResolvers<void>();
  const off = to.subscribe(stream.end, () => ended.resolve());
  await to.followUp("Go");
  await ended.promise;
  off();
  await vi.waitFor(() => expect(to.isIdle()).toBe(true));
}
const answer = (harness: MockRuntime) => harness.provider.calls.at(-1)!.messages.at(-1)!.content[0] as { text?: string; data?: JsonValue };

it("runs each user's scripts in a sandbox of their own, closed with that user's last Session", async () => {
  await runs(plugin(), [...run, ...run, ...run], async (harness) => {
    expect(opened).toHaveLength(0);
    const ann = await session(harness, { userId: "ann" });
    await say(ann);
    expect(answer(harness).data).toEqual({ result: 4, logs: [] });
    await say(await session(harness, { userId: "bob" }));
    const second = await session(harness, { userId: "ann" });
    await say(second);
    expect(opened.map(({ user, sandbox }) => [user, vi.mocked(sandbox.spawn).mock.calls.length])).toEqual([["ann", 2], ["bob", 1]]);
    await ann.dispose();
    expect(opened[0]!.sandbox.close).not.toHaveBeenCalled();
    await second.dispose();
    expect(opened[0]!.sandbox.close).toHaveBeenCalledOnce();
    expect(opened[1]!.sandbox.close).not.toHaveBeenCalled();
  });
  expect(opened[1]!.sandbox.close).toHaveBeenCalledOnce();
});

it("fails the call when the scope lacks the field, instead of sharing one sandbox", async () => {
  await runs(plugin(), run, async (harness) => {
    await say(await session(harness, { projectId: "p1" }));
    expect(answer(harness).text).toContain("has no userId");
    expect(opened).toHaveLength(0);
  });
});

it("resumes a script after an approval in the sandbox of the user who started it", async () => {
  const approving = new CodeModePlugin({ tools, requireApproval: ["math.double"], sandbox: ({ scope }) => userSandbox(String(scope.userId)) });
  await runs(approving, run, async (harness) => {
    const scope = { userId: "ann" };
    const paused = await harness.agent.generate("Go", { scope });
    expect(paused.status).toBe("suspended");
    // Nothing holds a sandbox while a person decides.
    expect(opened[0]!.sandbox.close).toHaveBeenCalledOnce();
    await harness.agent.generate({ resume: { interrupt: paused.interrupt!, value: { approved: true } } }, { scope });
    expect(answer(harness).data).toEqual({ result: 4, logs: [] });
    expect(opened.map(({ user }) => user)).toEqual(["ann", "ann"]);
    expect(opened[1]!.sandbox.close).toHaveBeenCalledOnce();
  });
});

it("does not count the start of a sandbox against the script's time", async () => {
  const start = () => new Promise<void>((resolve) => { setTimeout(resolve, 4_000); });
  const slow = new CodeModePlugin({ tools, timeoutMs: 3_000, sandbox: ({ scope }) => userSandbox(String(scope.userId), { start }) });
  await runs(slow, run, async (harness) => {
    await say(await session(harness, { userId: "ann" }));
    expect(answer(harness).data).toEqual({ result: 4, logs: [] });
  });
}, 20_000);

it("asks for a new sandbox after one was lost", async () => {
  let lost = false;
  const losing = new CodeModePlugin({
    tools,
    sandbox: ({ scope }) => userSandbox(String(scope.userId), lost ? {} : {
      spawn: async () => { lost = true; throw new BeavoryError("SandboxUnavailable", "Gone"); },
    }),
  });
  await runs(losing, [script("return 1;"), ...run], async (harness) => {
    await say(await session(harness, { userId: "ann" }));
    expect(answer(harness).data).toEqual({ result: 4, logs: [] });
    expect(opened).toHaveLength(2);
    expect(opened[0]!.sandbox.close).toHaveBeenCalledOnce();
  });
});

it("needs the plugin for a sandbox per scope", () => {
  expect(() => createRunCode({ tools, sandbox: () => userSandbox("ann") })).toThrow("needs CodeModePlugin");
});
