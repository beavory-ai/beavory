import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { BeavoryError, stream, type JsonObject, type Scope, type Session } from "@beavory/core";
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

it("refuses what it cannot keep, and has one identity whoever calls", () => {
  const sandbox = () => userSandbox("ann");
  expect(() => new WorkspacePlugin({ sandbox, root: directory })).toThrow(expect.objectContaining({ code: "InvalidConfiguration" }));
  expect(() => new WorkspacePlugin({ sandbox, tools: { edit_file: { reconcile: () => "completed" } } }))
    .toThrow(expect.objectContaining({ code: "InvalidConfiguration", message: expect.stringContaining("reconcile") }));
  expect(new WorkspacePlugin({ sandbox }).configurationId).toBe(JSON.stringify({
    tools: ["apply_patch", "edit_file"], confined: ["apply_patch", "edit_file"], sandbox: { per: "scope" },
  }));
  expect(opened).toHaveLength(0);
});
