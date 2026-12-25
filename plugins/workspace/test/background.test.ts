import { mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { AssistantMessage, MessageCodec, type JsonObject, type MessageData, type SessionHookHandle } from "@beavory/core";
import { type MockModelScript } from "@beavory/core/testing";
import { MockRuntime } from "../../../packages/core/src/testing/mock-runtime.js";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { SandboxProcess } from "@beavory/sandbox";
import { BackgroundCommands } from "../src/background.js";
import type { ToolExecutionContext } from "@beavory/core/tool";
import { createExecCommand, WorkspacePlugin } from "../src/index.js";

// When on, the log file opens in a directory that does not exist, as if it were removed or the disk were full.
const unwritableLog = vi.hoisted(() => ({ on: false }));
vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  return { ...fs, createWriteStream: (path: string, options?: object) => fs.createWriteStream(unwritableLog.on ? join(`${path}.missing`, "log") : path, options) };
});

const temporaryRoot = resolve(tmpdir());
const WAIT = { timeout: 10_000 };
let root: string;

beforeEach(async () => {
  root = await mkdtemp(join(temporaryRoot, "beavory-background-"));
});

afterEach(async () => {
  expect(resolve(root, "..")).toBe(temporaryRoot);
  // Windows can hold the directory briefly after a killed command exits.
  await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

let calls = 0;
const call = (name: string, args: JsonObject): MockModelScript => ({
  response: {
    message: MessageCodec.encode(new AssistantMessage([
      { type: "tool-call", toolCallId: `${name}-${++calls}`, toolName: name, arguments: args },
    ]))
  },
});
const node = (script: string) => `"${process.execPath}" -e "${script}"`;
const background = (script: string) => ({ command: node(script), reason: "Run in the background", background: true });
const lastMessage = (harness: MockRuntime, index: number): MessageData => harness.provider.calls[index]!.messages.at(-1)!;
const job = (message: MessageData) => (message.content[0] as unknown as { data: { jobId: string } }).data;
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

async function start(scripts: MockModelScript[], options: { maxBackgroundJobs?: number } = {}) {
  const harness = await MockRuntime.create({
    plugins: [new WorkspacePlugin({ root, tools: { exec_command: options } })],
    modelScripts: scripts,
  });
  const session = await harness.controller.createSession();
  await session.thread.create();
  return { harness, session };
}

const commandDirectories = async () =>
  new Set((await readdir(temporaryRoot)).filter((name) => name.startsWith("beavory-commands-")));
const output = (message: MessageData) =>
  (message.content[0] as unknown as { data: { output: string; truncated: boolean; running: boolean; exitCode: number | null } }).data;
const exists = (path: string) => stat(path).then(() => true, () => false);
// Prints "ready", then waits for a "go" file in the project before printing "done" and exiting.
const READY_THEN_GO = "const fs = require('fs'); fs.writeSync(1, 'ready\\n'); fs.writeFileSync('ready', '');"
  + " const t = setInterval(() => { if (fs.existsSync('go')) { clearInterval(t); console.log('done'); } }, 20)";

it("reads background output that holds U+0000 with U+FFFD in its place", async () => {
  const { harness, session } = await start([
    call("exec_command", background("process.stdout.write('a' + String.fromCharCode(0) + 'b')")),
    { text: "started" },
    { text: "noticed" },
    call("command_output", { jobId: "job-1" }),
    { text: "read" },
  ]);
  try {
    await session.followUp("list the files");
    // The exit message arrives as its own input, or in the running turn when the command ends early.
    await vi.waitFor(() => expect(harness.provider.calls.length).toBeGreaterThanOrEqual(3), WAIT);
    await vi.waitFor(() => expect(session.isIdle()).toBe(true), WAIT);
    await session.followUp("read it");
    await vi.waitFor(() => expect(harness.provider.calls).toHaveLength(5), WAIT);
    expect(output(lastMessage(harness, 4))).toEqual({ output: "a\uFFFDb", truncated: false, running: false, exitCode: 0 });
  } finally {
    await harness.dispose();
  }
});

it("runs a command in the background, reports its output through command_output and wakes the Session when it exits", async () => {
  // The output arrives through a pipe shortly after the marker file.
  const ready = vi.waitFor(async () => expect(await exists(join(root, "ready"))).toBe(true), WAIT).then(() => delay(300));
  const { harness, session } = await start([
    call("exec_command", background(READY_THEN_GO)),
    { text: "started" },
    { ...call("command_output", { jobId: "job-1" }), gate: ready },
    { text: "checked" },
    { text: "noticed" },
    call("command_output", { jobId: "job-1" }),
    { text: "read" },
  ]);
  try {
    await session.followUp("build it");
    await vi.waitFor(() => expect(harness.provider.calls).toHaveLength(2), WAIT);
    expect(job(lastMessage(harness, 1))).toEqual({ jobId: "job-1" });
    await vi.waitFor(() => expect(session.isIdle()).toBe(true), WAIT);
    await session.followUp("check it");
    await vi.waitFor(() => expect(harness.provider.calls).toHaveLength(4), WAIT);
    expect(output(lastMessage(harness, 3))).toEqual({ output: "ready\n", truncated: false, running: true, exitCode: null });
    await vi.waitFor(() => expect(session.isIdle()).toBe(true), WAIT);
    await writeFile(join(root, "go"), "");
    await vi.waitFor(() => expect(harness.provider.calls).toHaveLength(5), WAIT);
    const notice = JSON.stringify(lastMessage(harness, 4).content);
    expect(notice).toContain("job-1");
    expect(notice).toContain("exited with code 0");
    expect(notice).toContain("command_output");
    expect(notice).not.toContain(temporaryRoot.replaceAll("\\", "\\\\"));
    expect(notice).not.toContain("beavory-commands-");
    await vi.waitFor(() => expect(session.isIdle()).toBe(true), WAIT);
    await session.followUp("read it");
    await vi.waitFor(() => expect(harness.provider.calls).toHaveLength(7), WAIT);
    expect(output(lastMessage(harness, 6))).toEqual({ output: "ready\ndone\n", truncated: false, running: false, exitCode: 0 });
  } finally { await harness.dispose(); }
});

it("rejects command_output for another Session's job", async () => {
  const { harness, session } = await start([
    call("exec_command", background("setInterval(() => {}, 1000)")),
    { text: "started" },
    call("command_output", { jobId: "job-1" }),
    { text: "refused" },
  ]);
  try {
    await session.followUp("serve");
    await vi.waitFor(() => expect(harness.provider.calls).toHaveLength(2), WAIT);
    expect(job(lastMessage(harness, 1))).toEqual({ jobId: "job-1" });
    await vi.waitFor(() => expect(session.isIdle()).toBe(true), WAIT);
    const other = await harness.controller.createSession();
    await other.thread.create();
    await other.followUp("peek");
    await vi.waitFor(() => expect(harness.provider.calls).toHaveLength(4), WAIT);
    expect(JSON.stringify(lastMessage(harness, 3).content)).toContain("No background command job-1");
  } finally { await harness.dispose(); }
});

it("stops a background command without waking the Session", async () => {
  const { harness, session } = await start([
    call("exec_command", background("require('fs').writeFileSync('pid', String(process.pid)); setInterval(() => {}, 1000)")),
    { text: "started" },
    call("stop_command", { jobId: "job-1" }),
    { text: "stopped" },
  ]);
  try {
    await session.followUp("serve");
    await vi.waitFor(() => expect(harness.provider.calls).toHaveLength(2), WAIT);
    expect(job(lastMessage(harness, 1))).toEqual({ jobId: "job-1" });
    let pid = 0;
    await vi.waitFor(async () => { pid = Number(await readFile(join(root, "pid"), "utf8")); expect(pid).toBeGreaterThan(0); }, WAIT);
    await vi.waitFor(() => expect(session.isIdle()).toBe(true), WAIT);
    await session.followUp("stop it");
    await vi.waitFor(() => expect(harness.provider.calls).toHaveLength(4), WAIT);
    await vi.waitFor(() => expect(alive(pid)).toBe(false), WAIT);
    await delay(300);
    expect(harness.provider.calls).toHaveLength(4);
  } finally { await harness.dispose(); }
});

it("stops a Session's background commands and removes their output when it closes", async () => {
  const before = await commandDirectories();
  const { harness, session } = await start([
    call("exec_command", background("require('fs').writeFileSync('pid', String(process.pid)); setInterval(() => console.log('tick'), 50)")),
    { text: "started" },
  ]);
  try {
    await session.followUp("watch");
    await vi.waitFor(() => expect(harness.provider.calls).toHaveLength(2), WAIT);
    let pid = 0;
    await vi.waitFor(async () => { pid = Number(await readFile(join(root, "pid"), "utf8")); expect(pid).toBeGreaterThan(0); }, WAIT);
    const created = [...await commandDirectories()].filter((name) => !before.has(name));
    expect(created).toHaveLength(1);
    await vi.waitFor(() => expect(session.isIdle()).toBe(true), WAIT);
    await session.close();
    await vi.waitFor(() => expect(alive(pid)).toBe(false), WAIT);
    await vi.waitFor(async () => expect(await exists(join(temporaryRoot, created[0]!))).toBe(false), WAIT);
  } finally { await harness.dispose(); }
});

it("limits background commands per Session", async () => {
  const forever = background("setInterval(() => {}, 1000)");
  const { harness, session } = await start([
    call("exec_command", forever), { text: "one" },
    call("exec_command", forever), { text: "two" },
  ], { maxBackgroundJobs: 1 });
  try {
    await session.followUp("one");
    await vi.waitFor(() => expect(harness.provider.calls).toHaveLength(2), WAIT);
    await vi.waitFor(() => expect(session.isIdle()).toBe(true), WAIT);
    await session.followUp("two");
    await vi.waitFor(() => expect(harness.provider.calls).toHaveLength(4), WAIT);
    expect(JSON.stringify(lastMessage(harness, 3).content)).toContain("background commands");
  } finally { await harness.dispose(); }
});

it("rejects a background command outside a Session", async () => {
  const harness = await MockRuntime.create({
    plugins: [new WorkspacePlugin({ root, tools: { exec_command: true } })],
    modelScripts: [call("exec_command", background("console.log('ran')")), { text: "done" }],
  });
  try {
    const result = await harness.agent.generate("run it");
    expect(JSON.stringify(result.messages.find(({ role }) => role === "tool")?.content)).toContain("need a Session");
  } finally { await harness.dispose(); }
});

// A command whose own process ends when killed while a process it started, outside its reach, keeps the output open.
function heldOpen(): SandboxProcess {
  let exit!: () => void;
  return {
    stdin: new WritableStream(),
    stdout: new ReadableStream(),
    stderr: new ReadableStream(),
    exited: new Promise((resolve) => exit = () => resolve({ exitCode: 137, signal: null })),
    kill: async () => exit(),
  };
}
const fakeSession = (id: string) => ({ id, isDisposed: () => false, followUp: async () => { } }) as unknown as SessionHookHandle;
const STOP_DEADLINE_MS = 5_000;

it("reports no progress for a background command", async () => {
  const commands = new BackgroundCommands();
  const exec = createExecCommand({ root }, commands);
  const progress: unknown[] = [];
  const session = fakeSession("no-progress");
  commands.claim("start", session);
  try {
    const context = { signal: AbortSignal.any([]), toolExecutionId: "start", progress: (value: unknown) => progress.push(value) };
    await exec.execute(background("console.log('hi')"), context as unknown as ToolExecutionContext);
    await vi.waitFor(() => {
      commands.claim("read", session);
      expect(commands.output("read", "job-1")).toMatchObject({ output: "hi\n", running: false });
    }, WAIT);
    expect(progress).toEqual([]);
  } finally {
    await commands.dispose();
  }
});

it("stops a job, closes its Session and disposes without waiting forever for output a leftover process holds open", async () => {
  const commands = new BackgroundCommands();
  const session = fakeSession("held-open");
  for (const id of ["one", "two", "three"]) {
    commands.claim(id, session);
    await commands.start(id, async () => heldOpen());
  }
  const started = Date.now();
  commands.claim("stop", session);
  await commands.stop("stop", "job-1");
  await commands.close(session.id);
  expect(Date.now() - started).toBeLessThan(STOP_DEADLINE_MS);
  commands.claim("four", fakeSession("disposed"));
  await commands.start("four", async () => heldOpen());
  await commands.dispose();
  expect(Date.now() - started).toBeLessThan(2 * STOP_DEADLINE_MS);
}, 4 * STOP_DEADLINE_MS);

it("keeps running and reporting output when the job's log file cannot be written", async () => {
  const commands = new BackgroundCommands();
  const session = fakeSession("unwritable-log");
  let finish!: () => void;
  commands.claim("start", session);
  unwritableLog.on = true;
  await commands.start("start", async () => {
    let exit!: () => void;
    const stdout = new ReadableStream<Uint8Array>({
      start: (controller) => {
        controller.enqueue(new TextEncoder().encode("still here\n"));
        finish = () => { controller.close(); exit(); };
      }
    });
    return {
      stdin: new WritableStream(), stdout, stderr: new ReadableStream({ start: (controller) => controller.close() }),
      exited: new Promise((resolve) => exit = () => resolve({ exitCode: 0, signal: null })),
      kill: async () => finish(),
    };
  });
  await delay(100);
  unwritableLog.on = false;
  finish();
  await vi.waitFor(() => {
    commands.claim("read", session);
    expect(commands.output("read", "job-1")).toEqual({ output: "still here\n", truncated: false, running: false, exitCode: 0 });
  }, WAIT);
  await commands.close(session.id);
});
