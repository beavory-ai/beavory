import { afterAll, beforeAll, expect, test } from "vitest";
import { spawn } from "node:child_process";
import { mkdtemp, mkdir, writeFile, symlink, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";

const PACKAGES: Record<string, string> = {
  "@beavory/core": "packages/core", "@beavory/server": "packages/server", "@beavory/graph": "packages/graph",
  "@beavory/libsql": "plugins/database/libsql", "libsql": "plugins/database/libsql/node_modules/libsql",
  "zod": "packages/graph/node_modules/zod",
};
let root: string;

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "beavory-graph-cli-"));
  await mkdir(join(root, "src"));
  await mkdir(join(root, "node_modules/@beavory"), { recursive: true });
  await writeFile(join(root, "package.json"), JSON.stringify({ type: "module" }));
  for (const [name, path] of Object.entries(PACKAGES))
    await symlink(resolve(path), join(root, "node_modules", name), process.platform === "win32" ? "junction" : "dir");
  await writeFile(join(root, "src/index.ts"), `
import Database from "libsql";
import { END, Graph, append, defineNodeInterruption, last } from "@beavory/graph";
import { createLibsqlGraphStore } from "@beavory/libsql/graph";
import { Beavory } from "@beavory/server";
import { z } from "zod";
const approval = defineNodeInterruption({
  id: "approve", version: 1,
  responseSchema: z.object({ ok: z.boolean() }),
  resolve: (answer) => ({ approved: answer.ok }),
});
const store = await createLibsqlGraphStore({ database: new Database("graphs.db") });
// Stands in for a pooled database connection that the project keeps open: the command must still exit.
setInterval(() => {}, 60_000);
const approvalGraph = new Graph({ id: "approval", state: { approved: last(z.boolean().optional()), log: append(z.string()) } })
  .node("ask", (_state, ctx) => ctx.suspend(approval))
  .node("done", (state) => ({ log: state.approved ? "yes" : "no" }))
  .edge("ask", "done").edge("done", END).interruption(approval).start("ask");
const boom = new Graph({ id: "boom", state: { v: last(z.number().optional()) } })
  .node("a", () => { throw new Error("boom"); }).edge("a", END).start("a");
const waits = new Graph({ id: "waits", state: { v: last(z.number().optional()) } })
  .node("a", (_state, ctx) => new Promise<{ v: number }>((_resolve, reject) => {
    if (ctx.signal.aborted) reject(ctx.signal.reason);
    ctx.signal.addEventListener("abort", () => reject(ctx.signal.reason));
  })).edge("a", END).start("a");
const large = new Graph({ id: "large", state: { text: last(z.string().optional()) } })
  .node("a", () => ({ text: "x".repeat(1_000_000) })).edge("a", END).start("a");
export default new Beavory({ graphs: [{ graph: approvalGraph, store }, { graph: boom, store }, { graph: waits, store }, { graph: large, store }] });
`);
});
afterAll(async () => {
  if (!resolve(root).startsWith(resolve(tmpdir()) + sep)) throw Error("Unsafe test cleanup");
  await rm(root, { recursive: true, force: true, maxRetries: 5 });
});

function beavory(...args: string[]): Promise<{ code: number | null; stdout: string; stderr: string }> {
  const child = spawn(process.execPath, [resolve("packages/cli/dist/bin.js"), "graph", ...args], { cwd: root, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "", stderr = "";
  child.stdout.on("data", (value) => { stdout += value; });
  child.stderr.on("data", (value) => { stderr += value; });
  return new Promise((resolve, reject) => { child.once("error", reject); child.once("exit", (code) => resolve({ code, stdout, stderr })); });
}

test("run suspends, and resume in a new process completes", async () => {
  const run = await beavory("run", "approval", "--input", "{}");
  expect(run, run.stderr).toMatchObject({ code: 0 });
  const runId = run.stdout.match(/^suspended (\S+)$/m)?.[1];
  expect(runId).toBeTruthy();
  const resumed = await beavory("resume", "approval", runId!, "--answer", '{"ok":true}');
  expect(resumed, resumed.stderr).toMatchObject({ code: 0 });
  expect(resumed.stdout).toContain("completed");
  const runs = await beavory("runs", "approval", "--status", "completed");
  expect(runs.stdout).toContain(`${runId}  completed`);
}, 60000);

test("a failed run exits non-zero", async () => {
  const run = await beavory("run", "boom", "--input", "{}");
  expect(run.code).toBe(1);
  expect(run.stdout).toContain("failed: GraphNodeFailed");
}, 30000);

test("list and draw work", async () => {
  const list = await beavory("list");
  expect(list.stdout.trim().split(/\r?\n/)).toEqual(["approval  ask, done", "boom  a", "waits  a", "large  a"]);
  const draw = await beavory("draw", "approval");
  expect(draw.stdout).toMatch(/^flowchart/);
}, 30000);

test("a stop request to the CLI process cancels the run and stores it", async () => {
  // A process manager or CI stops the CLI itself; the CLI forwards that to the project process.
  const child = spawn(process.execPath, [resolve("packages/cli/dist/bin.js"), "graph", "run", "waits", "--input", "{}"], {
    cwd: root, windowsHide: true, stdio: ["ignore", "pipe", "pipe", "ipc"],
  });
  let stdout = "";
  child.stdout!.on("data", (value) => { stdout += value; });
  const exited = new Promise<number | null>((resolve) => child.once("exit", resolve));
  await expect.poll(() => stdout, { timeout: 20000 }).toContain("step 0: a");
  child.send("shutdown");
  expect(await exited).not.toBe(0);
  const runId = stdout.match(/^run (\S+)$/m)![1];
  const runs = await beavory("runs", "waits", "--status", "cancelled");
  expect(runs.stdout).toContain(`${runId}  cancelled`);
}, 60000);

test("large output is written in full before the process exits", async () => {
  const run = await beavory("run", "large", "--input", "{}");
  expect(run.code).toBe(0);
  expect(run.stdout).toContain("x".repeat(1_000_000));
  expect(run.stdout.trimEnd().endsWith("}")).toBe(true);
}, 60000);

test("bad arguments are reported without loading a project", async () => {
  const empty = await mkdtemp(join(tmpdir(), "beavory-graph-empty-"));
  try {
    const child = spawn(process.execPath, [resolve("packages/cli/dist/bin.js"), "graph", "explode"], { cwd: empty, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    let stderr = "";
    child.stderr.on("data", (value) => { stderr += value; });
    expect(await new Promise((resolve) => child.once("exit", resolve))).toBe(1);
    expect(stderr).toContain("Unknown graph command: explode");
    expect(stderr).not.toContain("src/index.ts");
  } finally {
    await rm(empty, { recursive: true, force: true, maxRetries: 5 });
  }
}, 30000);

test("an unknown subcommand prints usage and exits 1", async () => {
  const result = await beavory("explode");
  expect(result.code).toBe(1);
  expect(result.stderr).toContain("beavory: Unknown graph command: explode");
}, 30000);
