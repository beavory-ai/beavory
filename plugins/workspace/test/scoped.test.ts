import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { BeavoryError, stream, type JsonObject, type PluginContext, type Scope, type Session } from "@beavory/core";
import type { Tool } from "@beavory/core/tool";
import type { MockModelScript } from "@beavory/core/testing";
import type { Sandbox, SandboxProcess } from "@beavory/sandbox";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { MockRuntime } from "../../../packages/core/src/testing/mock-runtime.js";
import { spawnHost } from "../src/host-process.js";
import { WorkspacePlugin } from "../src/index.js";

const temporaryRoot = resolve(tmpdir());
let directory: string;
let opened: { user: string; sandbox: Sandbox }[];

beforeEach(async () => {
  directory = await mkdtemp(join(temporaryRoot, "beavory-scoped-"));
  opened = [];
});
afterEach(async () => {
  await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

/** A sandbox whose files are a directory per user. */
function userSandbox(user: string, overrides: Partial<Sandbox> = {}): Sandbox {
  const hostRoot = join(directory, user);
  const sandbox: Sandbox = {
    isolation: "process", location: "local", root: hostRoot, hostRoot,
    start: vi.fn(async () => { await mkdir(hostRoot, { recursive: true }); }),
    spawn: vi.fn(async (_file, options): Promise<SandboxProcess> => spawnHost(options!.args![1]!, { cwd: hostRoot, env: process.env })),
    close: vi.fn(async () => { }),
    ...overrides,
  };
  opened.push({ user, sandbox });
  return sandbox;
}
const plugin = () => new WorkspacePlugin({ sandbox: ({ scope }) => userSandbox(String(scope.userId)) });
const call = (name: string, input: JsonObject): MockModelScript => ({ toolCalls: [{ name, input }] });
const add = (path: string, text: string) => call("apply_patch", { patch: `*** Begin Patch\n*** Add File: ${path}\n+${text}\n*** End Patch` });
const command = (text: string, background = false) => call("exec_command", { command: text, reason: "Test", background });

async function runs(plugins: WorkspacePlugin[], modelScripts: MockModelScript[], work: (harness: MockRuntime) => Promise<void>) {
  const harness = await MockRuntime.create({ plugins, modelScripts });
  try { await work(harness); } finally { await harness.dispose(); }
}
async function session(harness: MockRuntime, scope?: Scope) {
  const created = await harness.controller.createSession(scope && { scope });
  await created.thread.create();
  return created;
}
/** Sends the input and waits for the run it starts to end. */
async function say(to: Session, text = "Go") {
  const ended = Promise.withResolvers<void>();
  const off = to.subscribe(stream.end, () => ended.resolve());
  await to.followUp(text);
  await ended.promise;
  off();
  await vi.waitFor(() => expect(to.isIdle()).toBe(true));
}
/** What the last tool answered the model. */
const answer = (harness: MockRuntime) => harness.provider.calls.at(-1)!.messages.at(-1)!.content[0] as { text?: string; data?: any };

it("gives each user a sandbox of their own, shared by that user's Sessions and opened by the first call", async () => {
  await runs([plugin()], [
    { text: "Hello" }, add("note.txt", "from ann"), { text: "ok" }, add("note.txt", "from bob"), { text: "ok" },
    call("read_file", { path: "note.txt" }), { text: "ok" }, command("echo ran> made.txt"), { text: "ok" },
  ], async (harness) => {
    const ann = await session(harness, { userId: "ann" });
    await say(ann, "Hi");
    expect(opened).toHaveLength(0);
    await say(ann, "Write");
    const bob = await session(harness, { userId: "bob" });
    await say(bob, "Write");
    const second = await session(harness, { userId: "ann" });
    await say(second, "Read");
    expect(answer(harness).data).toEqual({ text: "from ann\n", nextLine: null });
    await say(second, "Run");
    expect(opened.map(({ user }) => user)).toEqual(["ann", "bob"]);
    expect(await readFile(join(directory, "ann", "made.txt"), "utf8")).toMatch(/ran/);
    expect(await readFile(join(directory, "bob", "note.txt"), "utf8")).toBe("from bob\n");
    // It closes with the last Session of its user.
    const [forAnn, forBob] = opened.map(({ sandbox }) => sandbox.close);
    await ann.dispose();
    expect(forAnn).not.toHaveBeenCalled();
    await second.dispose();
    expect(forAnn).toHaveBeenCalledOnce();
    expect(forBob).not.toHaveBeenCalled();
  });
  expect(opened[1]!.sandbox.close).toHaveBeenCalledOnce();
});

it("fails the call when the scope lacks the field, instead of sharing one sandbox", async () => {
  await runs([plugin()], [command("echo x"), { text: "ok" }, call("read_file", { path: "a" }), { text: "ok" }], async (harness) => {
    await say(await session(harness), "Run");
    expect(answer(harness).text).toContain("has no userId");
    await say(await session(harness, { projectId: "p1" }), "Run");
    expect(answer(harness).text).toContain("has no userId");
    expect(opened).toHaveLength(0);
  });
});

it("serves an Agent run without a Session for as long as it runs", async () => {
  await runs([plugin()], [add("a.txt", "a"), call("read_file", { path: "a.txt" }), { text: "ok" }], async (harness) => {
    await harness.agent.generate("Go", { scope: { userId: "ann" } });
    expect(answer(harness).data.text).toBe("a\n");
    expect(opened).toHaveLength(1);
    expect(opened[0]!.sandbox.close).toHaveBeenCalledOnce();
  });
});

it("asks for a new sandbox after one was lost, and keeps one that was only full", async () => {
  const errors = ["SandboxCapacity", "SandboxUnavailable"];
  const failing = new WorkspacePlugin({
    sandbox: ({ scope }) => {
      const sandbox = userSandbox(String(scope.userId));
      const spawn = sandbox.spawn;
      sandbox.spawn = async (...args) => {
        const code = errors.shift();
        if (code) throw new BeavoryError(code, code);
        return spawn(...args);
      };
      return sandbox;
    },
  });
  await runs([failing], [command("echo 1"), command("echo 2"), command("echo 3"), { text: "ok" }], async (harness) => {
    await say(await session(harness, { userId: "ann" }), "Run");
    expect(answer(harness).data.stdout.trim()).toBe("3");
    expect(opened).toHaveLength(2);
    expect(opened[0]!.sandbox.close).toHaveBeenCalledOnce();
  });
});

it("stops waiting for a sandbox to start when the run is aborted", async () => {
  const starting = Promise.withResolvers<void>();
  const waiting = new WorkspacePlugin({
    sandbox: ({ scope }) => userSandbox(String(scope.userId), { start: () => { starting.resolve(); return new Promise(() => { }); } }),
  });
  await runs([waiting], [command("echo 1"), { text: "ok" }], async (harness) => {
    const ann = await session(harness, { userId: "ann" });
    const run = say(ann);
    await starting.promise;
    await ann.abort();
    await run;
    expect(opened[0]!.sandbox.spawn).not.toHaveBeenCalled();
  });
});

it("runs background commands in the user's sandbox and stops them with the Session", async () => {
  await runs([plugin()], [
    command(`"${process.execPath}" -e "console.log('up'); setInterval(() => {}, 1000)"`, true), { text: "ok" },
    call("command_output", { jobId: "job-1" }), { text: "ok" },
  ], async (harness) => {
    const ann = await session(harness, { userId: "ann" });
    await say(ann, "Start");
    expect(answer(harness).data).toEqual({ jobId: "job-1" });
    await say(ann, "Look");
    expect(answer(harness).data.running).toBe(true);
    await ann.dispose();
    expect(opened[0]!.sandbox.close).toHaveBeenCalledOnce();
  });
});

it("recovers an interrupted edit in the sandbox of the user who made it", async () => {
  const reconcile = vi.fn(() => "safeToRetry" as const);
  let lost = false;
  const interrupted = new WorkspacePlugin({
    sandbox: ({ scope }) => {
      const sandbox = userSandbox(String(scope.userId));
      const start = sandbox.start;
      // The second start is the edit's; storage failing there leaves its outcome unknown.
      let starts = 0;
      sandbox.start = async () => {
        await start();
        if (scope.userId === "bob" && ++starts === 2 && !lost) {
          lost = true;
          throw new BeavoryError("StorageUnavailable", "Lost");
        }
      };
      return sandbox;
    },
    tools: { edit_file: { reconcile } },
  });
  const edits = [{ oldText: "pending", newText: "paid" }];
  await runs([interrupted], [
    add("a.txt", "ann pending"), { text: "ok" }, add("a.txt", "bob pending"), call("edit_file", { path: "a.txt", edits }), { text: "ok" },
  ], async (harness) => {
    await say(await session(harness, { userId: "ann" }));
    const bob = await session(harness, { userId: "bob" });
    let streamId = "";
    bob.subscribe(stream.end, (event) => { streamId = event.streamId!; });
    await say(bob);
    expect(lost).toBe(true);
    expect(await readFile(join(directory, "bob", "a.txt"), "utf8")).toBe("bob pending\n");
    await bob.recover({ streamId });
    await vi.waitFor(async () => expect(await readFile(join(directory, "bob", "a.txt"), "utf8")).toBe("bob paid\n"));
    await vi.waitFor(() => expect(bob.isIdle()).toBe(true));
    expect(reconcile).toHaveBeenCalledExactlyOnceWith({ toolExecutionId: expect.any(String), path: "a.txt", edits, scope: { userId: "bob" } });
    expect(await readFile(join(directory, "ann", "a.txt"), "utf8")).toBe("ann pending\n");
  });
});

it("closes a sandbox that only recovery opened, and does not guess without a user", async () => {
  const edit = vi.fn(() => "completed" as const);
  const patch = vi.fn(() => ({ status: "completed" as const, paths: ["a.txt"] }));
  const tools = new Map<string, Tool>();
  await new WorkspacePlugin({
    sandbox: ({ scope }) => userSandbox(String(scope.userId)),
    tools: { edit_file: { reconcile: edit }, apply_patch: { reconcile: patch } },
  }).setup({ tools: { register: (tool: Tool) => tools.set(tool.name, tool) }, hook: () => { }, defer: () => { } } as unknown as PluginContext);
  await mkdir(join(directory, "ann"));
  await writeFile(join(directory, "ann", "a.txt"), "paid");
  const ask = (name: string, input: object, scope: Scope) => tools.get(name)!.recovery!.reconcile({ id: "call", key: "call", input, scope });
  const edited = { path: "a.txt", edits: [{ oldText: "pending", newText: "paid" }] };
  const patched = { patch: "*** Begin Patch\n*** Add File: a.txt\n+paid\n*** End Patch" };
  expect(await ask("edit_file", edited, { userId: "ann" })).toEqual({ status: "completed", output: "Edited a.txt" });
  expect(await ask("apply_patch", patched, { userId: "ann" })).toEqual({ status: "completed", output: { paths: ["a.txt"] } });
  expect(opened).toHaveLength(2);
  for (const { sandbox } of opened) expect(sandbox.close).toHaveBeenCalledOnce();
  expect(await ask("edit_file", edited, {})).toEqual({ status: "unknown" });
  expect(await ask("apply_patch", patched, { projectId: "p1" })).toEqual({ status: "unknown" });
  expect(edit).toHaveBeenCalledOnce();
  expect(patch).toHaveBeenCalledOnce();
  expect(opened).toHaveLength(2);
});

it("refuses what it cannot keep, and has one identity whoever calls", () => {
  const sandbox = () => userSandbox("ann");
  expect(() => new WorkspacePlugin({ sandbox, root: directory })).toThrow(expect.objectContaining({ code: "InvalidConfiguration" }));
  expect(new WorkspacePlugin({ sandbox }).configurationId).toBe(JSON.stringify({
    tools: ["apply_patch", "edit_file"], confined: ["apply_patch", "edit_file"], sandbox: { per: "scope" },
  }));
  expect(opened).toHaveLength(0);
});
