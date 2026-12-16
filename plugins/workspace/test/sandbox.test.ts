import { createServer, type Server } from "node:http";
import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { ToolExecutionContext } from "@tessar/core/tool";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from "vitest";
import { createExecCommand, WorkspacePlugin, type ExecCommandOptions } from "../src/index.js";

const context = { signal: AbortSignal.any([]) } as ToolExecutionContext;
const LINUX = process.platform === "linux";
let directory: string, root: string, server: Server, port: number;

beforeAll(async () => {
  server = createServer((_request, response) => response.end("hello from host"));
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  port = (server.address() as { port: number }).port;
});

afterAll(() => new Promise<void>((done) => server.close(() => done())));

beforeEach(async () => {
  directory = await mkdtemp(join(resolve(tmpdir()), "tessar-sandbox-"));
  root = join(directory, "root");
  await mkdir(root);
});

afterEach(async () => {
  await rm(directory, { recursive: true, force: true });
});

async function run(command: string, sandbox: ExecCommandOptions["sandbox"] = true) {
  const result = await createExecCommand({ root, sandbox }).execute({ command, reason: "Probe the sandbox" }, context);
  return (result.content[0] as unknown as { data: { stdout: string; stderr: string; exitCode: number | null } }).data;
}

it.runIf(LINUX)("writes inside root and the temporary directory only", async () => {
  const outside = join(homedir(), `tessar-sandbox-probe-${process.pid}`);
  try {
    const result = await run(`echo in > in.txt && echo tmp > "${directory}/tmp.txt" && echo out > "${outside}"`);
    expect(result.exitCode).not.toBe(0);
    expect((await stat(join(root, "in.txt"))).isFile()).toBe(true);
    expect((await stat(join(directory, "tmp.txt"))).isFile()).toBe(true);
    await expect(stat(outside)).rejects.toHaveProperty("code", "ENOENT");
  } finally {
    await rm(outside, { force: true });
  }
});

it.runIf(LINUX)("hides denied paths and the workspace's .env files", async () => {
  const secrets = join(directory, "secrets");
  await mkdir(secrets);
  await writeFile(join(secrets, "key"), "private key");
  await writeFile(join(root, ".env.local"), "TOKEN=private");
  const result = await run(`cat "${secrets}/key" .env.local; ls "${secrets}"`, { denyRead: [secrets] });
  expect(result.stdout).not.toContain("private");
  expect(result.stdout).not.toContain("key");
});

it.runIf(LINUX)("has no network unless a domain is allowed", async () => {
  const result = await run(`curl -s --max-time 5 http://127.0.0.1:${port}`);
  expect(result.exitCode).not.toBe(0);
  expect(result.stdout).not.toContain("hello");
});

it.runIf(LINUX)("reaches allowed domains through the proxy and refuses others", async () => {
  const sandbox = { allowedDomains: ["localhost"] };
  expect((await run(`curl -s --max-time 5 http://localhost:${port}`, sandbox)).stdout).toBe("hello from host");
  expect((await run(`curl -s --max-time 5 --proxytunnel http://localhost:${port}`, sandbox)).stdout).toBe("hello from host");
  expect((await run(`curl -s --max-time 5 -o /dev/null -w "%{http_code}" http://127.0.0.1:${port}`, sandbox)).stdout).toBe("403");
});

it.runIf(LINUX)("returns the command's exit code", async () => {
  expect((await run("exit 7")).exitCode).toBe(7);
  expect((await run("exit 3", { allowedDomains: ["localhost"] })).exitCode).toBe(3);
});

it.runIf(LINUX)("lets a confined workspace run sandboxed commands", () => {
  expect(() => new WorkspacePlugin(root, { tools: { edit_file: { confine: true }, exec_command: { sandbox: true } } })).not.toThrow();
});

it.runIf(process.platform === "win32")("rejects a sandbox where the platform has none", () => {
  expect(() => createExecCommand({ root, sandbox: true })).toThrow(expect.objectContaining({ code: "InvalidConfiguration" }));
});
