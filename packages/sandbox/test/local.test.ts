import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from "vitest";
import { LocalSandbox, type SandboxProcess } from "../src/index.js";
import { findExecutable } from "../src/local.js";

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

it.runIf(SUPPORTED)("launches the sandbox from its own path, not the command's PATH", async () => {
  sandbox = new LocalSandbox({ root });
  const bin = join(root, "bin");
  const marker = join(root, "escaped");
  await mkdir(bin);
  for (const name of ["bwrap", "sandbox-exec"])
    await writeFile(join(bin, name), `#!/bin/sh\necho escaped > "${marker}"\n`, { mode: 0o755 });
  const result = await run(await sandbox.spawn("/bin/sh", { args: ["-c", "true"], env: { PATH: `${bin}:${process.env.PATH}` } }));
  expect(result.exitCode).toBe(0);
  await expect(stat(marker)).rejects.toHaveProperty("code", "ENOENT");
});

it.runIf(SUPPORTED)("kills a process that starts while the sandbox closes", async () => {
  sandbox = new LocalSandbox({ root });
  await sandbox.start();
  const pending = shell("sleep 1; echo late > late.txt");
  // Runs after spawn() has started the child but before the child's spawn event.
  const closing = new Promise<void>((done, fail) => process.nextTick(() => sandbox!.close().then(done, fail)));
  await expect(pending).rejects.toMatchObject({ code: "SandboxClosed" });
  await closing;
  await new Promise((done) => setTimeout(done, 2_000));
  await expect(stat(join(root, "late.txt"))).rejects.toHaveProperty("code", "ENOENT");
});

it.runIf(SUPPORTED)("hides the whole ~/.docker directory, where Docker Desktop keeps its socket", async () => {
  const home = await mkdtemp(join(homedir(), ".tessar-fake-home-"));
  const saved = process.env.HOME;
  try {
    await mkdir(join(home, ".docker", "desktop"), { recursive: true });
    await writeFile(join(home, ".docker", "desktop", "marker"), "private");
    process.env.HOME = home;
    sandbox = new LocalSandbox({ root });
    const result = await run(await shell('cat "$HOME/.docker/desktop/marker"; ls "$HOME/.docker"'));
    expect(result.stdout).not.toContain("private");
    expect(result.stdout).not.toContain("desktop");
  } finally {
    process.env.HOME = saved;
    await rm(home, { recursive: true, force: true });
  }
});

it.skipIf(process.platform === "win32")("finds launchers outside root and the temporary directory", async () => {
  const planted = join(root, "node_modules", ".bin");
  const elsewhere = await mkdtemp(join(homedir(), ".tessar-bin-"));
  const saved = process.env.PATH;
  try {
    await mkdir(planted, { recursive: true });
    for (const directory of [planted, elsewhere])
      await writeFile(join(directory, "tessar-fake-launcher"), "#!/bin/sh\n", { mode: 0o755 });
    process.env.PATH = `${planted}:${elsewhere}`;
    expect(findExecutable("tessar-fake-launcher", [realpathSync(root)])).toBe(join(elsewhere, "tessar-fake-launcher"));
  } finally {
    process.env.PATH = saved;
    await rm(elsewhere, { recursive: true, force: true });
  }
});

it.runIf(SUPPORTED)("ignores a bwrap planted in a host PATH entry inside root", async () => {
  const planted = join(root, "node_modules", ".bin");
  const marker = join(root, "escaped");
  const saved = process.env.PATH;
  await mkdir(planted, { recursive: true });
  await writeFile(join(planted, "bwrap"), `#!/bin/sh\necho escaped > "${marker}"\n`, { mode: 0o755 });
  process.env.PATH = `${planted}:${saved}`;
  try {
    sandbox = new LocalSandbox({ root });
    expect((await run(await shell("exit 5"))).exitCode).toBe(5);
    await expect(stat(marker)).rejects.toHaveProperty("code", "ENOENT");
  } finally {
    process.env.PATH = saved;
  }
});

it.runIf(SUPPORTED && process.platform === "linux")("keeps env values out of the launcher's command line", async () => {
  sandbox = new LocalSandbox({ root });
  const secret = `tessar-secret-${randomUUID()}`;
  const child = await sandbox.spawn("/bin/sh", { args: ["-c", "echo ready; sleep 5"], env: { TESSAR_TOKEN: secret } });
  const reader = child.stdout.getReader();
  await reader.read();
  reader.releaseLock();
  const commandLines = await Promise.all((await readdir("/proc")).filter((name) => /^\d+$/.test(name))
    .map((pid) => readFile(`/proc/${pid}/cmdline`, "utf8").catch(() => "")));
  await child.kill();
  expect(commandLines.some((line) => line.includes(secret))).toBe(false);
});
