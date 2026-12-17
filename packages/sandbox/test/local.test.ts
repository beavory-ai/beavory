import { spawnSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from "vitest";
import { LocalSandbox, type SandboxProcess } from "../src/index.js";

const SUPPORTED = process.platform === "darwin" || (process.platform === "linux"
  && spawnSync("bwrap", ["--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc", "--unshare-net", "--unshare-pid", "true"]).status === 0);
let root: string, server: Server, port: number;
let sandbox: LocalSandbox | undefined;

beforeAll(async () => {
  server = createServer((_request, response) => response.end("hello from host"));
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  port = (server.address() as { port: number }).port;
});

afterAll(() => new Promise<void>((done) => server.close(() => done())));

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "tessar-local-sandbox-"));
});

afterEach(async () => {
  await sandbox?.close();
  sandbox = undefined;
  await rm(root, { recursive: true, force: true });
});

async function run(child: SandboxProcess) {
  await child.stdin.close();
  const [stdout, exit] = await Promise.all([new Response(child.stdout).text(), child.exited, new Response(child.stderr).text()]);
  return { stdout, exitCode: exit.exitCode };
}

function shell(command: string) {
  return sandbox!.spawn("/bin/sh", { args: ["-c", command] });
}

it.runIf(process.platform === "win32")("rejects Windows, naming the supported platforms", () => {
  expect(() => new LocalSandbox({ root })).toThrow(expect.objectContaining({
    code: "InvalidConfiguration",
    message: expect.stringMatching(/Linux.*macOS/),
  }));
});

it("requires a root", () => {
  for (const options of [{}, { root: "" }, { root: "  " }])
    expect(() => new LocalSandbox(options as { root: string })).toThrow(expect.objectContaining({
      code: "InvalidConfiguration",
      message: expect.stringContaining("root"),
    }));
});

it("rejects blank allowed domains", () => {
  expect(() => new LocalSandbox({ root, allowedDomains: [""] })).toThrow(expect.objectContaining({
    code: "InvalidConfiguration",
    message: expect.stringContaining("sandbox.allowedDomains"),
  }));
});

it.runIf(SUPPORTED)("describes a local process sandbox at the real root", () => {
  sandbox = new LocalSandbox({ root });
  expect(sandbox.isolation).toBe("process");
  expect(sandbox.location).toBe("local");
  expect(sandbox.root).toBe(realpathSync(root));
  expect(sandbox.hostRoot).toBe(realpathSync(root));
  expect("files" in sandbox).toBe(false);
});

it.runIf(SUPPORTED)("shares one start between concurrent calls", async () => {
  sandbox = new LocalSandbox({ root, allowedDomains: ["localhost"] });
  await Promise.all([sandbox.start(), sandbox.start()]);
  expect(await run(await shell("exit 4"))).toEqual({ stdout: "", exitCode: 4 });
});

it.runIf(SUPPORTED)("refuses to spawn after close", async () => {
  sandbox = new LocalSandbox({ root });
  await sandbox.close();
  await expect(shell("true")).rejects.toMatchObject({ code: "SandboxClosed" });
});

it.runIf(SUPPORTED)("reaches allowed domains through the proxy and refuses others", async () => {
  sandbox = new LocalSandbox({ root, allowedDomains: ["localhost"] });
  expect((await run(await shell(`curl -s --max-time 5 http://localhost:${port}`))).stdout).toBe("hello from host");
  expect((await run(await shell(`curl -s --max-time 5 --proxytunnel http://localhost:${port}`))).stdout).toBe("hello from host");
  expect((await run(await shell(`curl -s --max-time 5 -o /dev/null -w "%{http_code}" http://127.0.0.1:${port}`))).stdout).toBe("403");
  expect((await run(await shell("exit 3"))).exitCode).toBe(3);
});

it.runIf(SUPPORTED)("has no network when no domain is allowed", async () => {
  sandbox = new LocalSandbox({ root });
  const result = await run(await shell(`curl -s --max-time 5 http://localhost:${port}`));
  expect(result.exitCode).not.toBe(0);
  expect(result.stdout).not.toContain("hello");
});
