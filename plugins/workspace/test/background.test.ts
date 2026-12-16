import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { AssistantMessage, MessageCodec, type JsonObject, type MessageData } from "@tessar/core";
import { AgentHarness, type ModelScript } from "@tessar/core/testing";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { WorkspacePlugin } from "../src/index.js";

const temporaryRoot = resolve(tmpdir());
const WAIT = { timeout: 10_000 };
let root: string;

beforeEach(async () => {
  root = await mkdtemp(join(temporaryRoot, "tessar-background-"));
});

afterEach(async () => {
  expect(resolve(root, "..")).toBe(temporaryRoot);
  await rm(root, { recursive: true, force: true });
});

let calls = 0;
const call = (name: string, args: JsonObject): ModelScript => ({
  response: { message: MessageCodec.encode(new AssistantMessage([
    { type: "tool-call", toolCallId: `${name}-${++calls}`, name, arguments: args },
  ])) },
});
const node = (script: string) => `"${process.execPath}" -e "${script}"`;
const background = (script: string) => ({ command: node(script), reason: "Run in the background", background: true });
const lastMessage = (harness: AgentHarness, index: number): MessageData => harness.provider.calls[index]!.messages.at(-1)!;
const job = (message: MessageData) => (message.content[0] as unknown as { data: { jobId: string; outputPath: string } }).data;
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

async function start(scripts: ModelScript[], options: { maxBackgroundJobs?: number } = {}) {
  const harness = await AgentHarness.create({
    plugins: [new WorkspacePlugin(root, { tools: { exec_command: options } })],
    modelScripts: scripts,
  });
  const session = await harness.controller.createSession();
  await session.thread.create();
  return { harness, session };
}

it("runs a command in the background and wakes the Session with its output file when it exits", async () => {
  const { harness, session } = await start([
    call("exec_command", background("setTimeout(() => console.log('done'), 300)")),
    { text: "started" },
    { text: "noticed" },
  ]);
  try {
    await session.followUp("build it");
    await vi.waitFor(() => expect(harness.provider.calls).toHaveLength(3), WAIT);
    const { jobId, outputPath } = job(lastMessage(harness, 1));
    const notice = JSON.stringify(lastMessage(harness, 2).content);
    expect(notice).toContain(jobId);
    expect(notice).toContain("exited with code 0");
    expect(notice).toContain(JSON.stringify(outputPath).slice(1, -1));
    expect((await readFile(outputPath, "utf8")).trim()).toBe("done");
  } finally { await harness.dispose(); }
});

it("stops a background command without waking the Session", async () => {
  const { harness, session } = await start([
    call("exec_command", background("console.log(process.pid); setInterval(() => {}, 1000)")),
    { text: "started" },
    call("stop_command", { jobId: "job-1" }),
    { text: "stopped" },
  ]);
  try {
    await session.followUp("serve");
    await vi.waitFor(() => expect(harness.provider.calls).toHaveLength(2), WAIT);
    const { jobId, outputPath } = job(lastMessage(harness, 1));
    expect(jobId).toBe("job-1");
    let pid = 0;
    await vi.waitFor(async () => { pid = Number(await readFile(outputPath, "utf8")); expect(pid).toBeGreaterThan(0); }, WAIT);
    await vi.waitFor(() => expect(session.isIdle()).toBe(true), WAIT);
    await session.followUp("stop it");
    await vi.waitFor(() => expect(harness.provider.calls).toHaveLength(4), WAIT);
    await vi.waitFor(() => expect(alive(pid)).toBe(false), WAIT);
    await delay(300);
    expect(harness.provider.calls).toHaveLength(4);
  } finally { await harness.dispose(); }
});

it("stops a Session's background commands and removes their output when it closes", async () => {
  const { harness, session } = await start([
    call("exec_command", background("setInterval(() => console.log('tick'), 50)")),
    { text: "started" },
  ]);
  try {
    await session.followUp("watch");
    await vi.waitFor(() => expect(harness.provider.calls).toHaveLength(2), WAIT);
    const { outputPath } = job(lastMessage(harness, 1));
    await vi.waitFor(async () => expect(await readFile(outputPath, "utf8")).toContain("tick"), WAIT);
    await vi.waitFor(() => expect(session.isIdle()).toBe(true), WAIT);
    await session.close();
    await vi.waitFor(() => expect(stat(outputPath)).rejects.toHaveProperty("code", "ENOENT"), WAIT);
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
  const harness = await AgentHarness.create({
    plugins: [new WorkspacePlugin(root, { tools: { exec_command: true } })],
    modelScripts: [call("exec_command", background("console.log('ran')")), { text: "done" }],
  });
  try {
    const result = await harness.agent.generate("run it");
    expect(JSON.stringify(result.output.find(({ role }) => role === "tool")?.content)).toContain("need a Session");
  } finally { await harness.dispose(); }
});
