import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { createServer as createSocketServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import { dirname, join, posix } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from "vitest";
import { LocalSandbox, type SandboxProcess } from "../src/index.js";
import { findExecutable, gitOptions, gitProfile } from "../src/local.js";
import { commandDirectory } from "../src/options.js";

const SUPPORTED = process.platform === "darwin" || (process.platform === "linux"
  && spawnSync("bwrap", ["--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc", "--unshare-net", "--unshare-pid", "true"]).status === 0);
const NO_PERMISSIONS = 0o000;
const OWNER_PERMISSIONS = 0o700;
let root: string, server: Server, port: number;
let sandbox: LocalSandbox | undefined;

beforeAll(async () => {
  server = createServer((_request, response) => response.end("hello from host"));
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  port = (server.address() as { port: number }).port;
});

afterAll(() => new Promise<void>((done) => server.close(() => done())));

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "beavory-local-sandbox-"));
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

function shell(command: string, cwd?: string) {
  return sandbox!.spawn("/bin/sh", { args: ["-c", command], ...(cwd === undefined ? {} : { cwd }) });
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

it("resolves a command directory inside root and rejects one outside", () => {
  expect(commandDirectory("/r", undefined, posix)).toBe("/r");
  expect(commandDirectory("/r", "a/b", posix)).toBe("/r/a/b");
  expect(commandDirectory("/r", "/r/a", posix)).toBe("/r/a");
  // A name starting with dots stays inside; a path that leaves and comes back resolves inside.
  expect(commandDirectory("/r", "..a", posix)).toBe("/r/..a");
  expect(commandDirectory("/r", "/r/a/../b", posix)).toBe("/r/b");
  for (const cwd of ["..", "/", "/rx", 5 as never])
    expect(() => commandDirectory("/r", cwd, posix)).toThrow(expect.objectContaining({ code: "InvalidConfiguration" }));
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

// root ignores directory permissions, so chmod cannot deny it a directory.
it.runIf(SUPPORTED && process.getuid?.() !== 0)("rejects a cwd under a directory it cannot enter with InvalidConfiguration", async () => {
  await mkdir(join(root, "locked", "sub"), { recursive: true });
  await chmod(join(root, "locked"), NO_PERMISSIONS);
  try {
    sandbox = new LocalSandbox({ root });
    for (const cwd of ["locked/sub", "locked"])
      await expect(shell("true", cwd)).rejects.toMatchObject({ code: "InvalidConfiguration", message: expect.stringContaining(cwd) });
  } finally {
    await chmod(join(root, "locked"), OWNER_PERMISSIONS);
  }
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
  const home = await mkdtemp(join(homedir(), ".beavory-fake-home-"));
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
  const elsewhere = await mkdtemp(join(homedir(), ".beavory-bin-"));
  const saved = process.env.PATH;
  try {
    await mkdir(planted, { recursive: true });
    for (const directory of [planted, elsewhere])
      await writeFile(join(directory, "beavory-fake-launcher"), "#!/bin/sh\n", { mode: 0o755 });
    process.env.PATH = `${planted}:${elsewhere}`;
    expect(findExecutable("beavory-fake-launcher", [realpathSync(root)])).toBe(join(elsewhere, "beavory-fake-launcher"));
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
  const secret = `beavory-secret-${randomUUID()}`;
  const child = await sandbox.spawn("/bin/sh", { args: ["-c", "echo ready; sleep 5"], env: { BEAVORY_TOKEN: secret } });
  const reader = child.stdout.getReader();
  await reader.read();
  reader.releaseLock();
  const commandLines = await Promise.all((await readdir("/proc")).filter((name) => /^\d+$/.test(name))
    .map((pid) => readFile(`/proc/${pid}/cmdline`, "utf8").catch(() => "")));
  await child.kill();
  expect(commandLines.some((line) => line.includes(secret))).toBe(false);
});

it.runIf(SUPPORTED)("gives each sandbox its own temporary directory, kept until close", async () => {
  const name = `beavory-own-tmp-${randomUUID()}`;
  sandbox = new LocalSandbox({ root });
  const other = new LocalSandbox({ root });
  try {
    const directories = process.platform === "linux" ? ["/tmp", "${TMPDIR:-/tmp}"] : ["$TMPDIR"];
    for (const directory of directories)
      expect((await run(await shell(`echo kept > "${directory}/${name}" && cat "${directory}/${name}"`))).stdout).toBe("kept\n");
    expect((await run(await other.spawn("/bin/sh", { args: ["-c", `cat "\${TMPDIR:-/tmp}/${name}"`] }))).stdout).toBe("");
    const temporary = tmpdir();
    const owners = (await readdir(temporary)).filter((entry) => existsSync(join(temporary, entry, name)));
    expect(owners).toHaveLength(1);
    await sandbox.close();
    expect(existsSync(join(temporary, owners[0]!))).toBe(false);
  } finally {
    await other.close();
  }
});

it.runIf(SUPPORTED)("lets commands write the host's package caches only with writableCaches: true", async () => {
  const home = await mkdtemp(join(homedir(), ".beavory-fake-home-"));
  const saved = process.env.HOME;
  const write = 'echo probe > "$HOME/.cache/beavory-probe"; echo probe > "$HOME/beavory-probe"; echo probe > "$HOME/.cache/denied/planted"';
  try {
    await mkdir(join(home, ".cache", "denied"), { recursive: true });
    process.env.HOME = home;
    sandbox = new LocalSandbox({ root });
    await run(await shell(write));
    await expect(stat(join(home, ".cache", "beavory-probe"))).rejects.toHaveProperty("code", "ENOENT");
    await expect(stat(join(home, "beavory-probe"))).rejects.toHaveProperty("code", "ENOENT");
    await sandbox.close();
    sandbox = new LocalSandbox({ root, denyRead: ["~/.cache/denied"], writableCaches: true });
    await run(await shell(write));
    expect(await readFile(join(home, ".cache", "beavory-probe"), "utf8")).toBe("probe\n");
    await expect(stat(join(home, "beavory-probe"))).rejects.toHaveProperty("code", "ENOENT");
    await expect(stat(join(home, ".cache", "denied", "planted"))).rejects.toHaveProperty("code", "ENOENT");
  } finally {
    process.env.HOME = saved;
    await rm(home, { recursive: true, force: true });
  }
});

/** Every path under `directory`, to compare before and after. */
async function tree(directory: string): Promise<string[]> {
  return (await readdir(directory, { recursive: true })).sort();
}

it.runIf(SUPPORTED)("gives commands their own package caches by default, kept between commands", async () => {
  const home = await mkdtemp(join(homedir(), ".beavory-fake-home-"));
  const saved = process.env.HOME;
  try {
    await mkdir(join(home, ".npm"));
    await mkdir(join(home, ".cache"));
    const before = await tree(home);
    process.env.HOME = home;
    sandbox = new LocalSandbox({ root });
    const variables = ["npm_config_cache", "XDG_CACHE_HOME", "XDG_DATA_HOME", "PIP_CACHE_DIR", "GOCACHE", "GOMODCACHE", "COREPACK_HOME"];
    const printed = (await run(await shell(variables.map((name) => `printenv ${name}`).join("; ")))).stdout.trim().split("\n");
    expect(printed).toHaveLength(variables.length);
    for (const path of printed) expect(path.startsWith(home)).toBe(false);
    const name = `beavory-cache-${randomUUID()}`;
    for (const variable of variables)
      expect((await run(await shell(`mkdir -p "$${variable}" && echo kept > "$${variable}/${name}"`))).exitCode).toBe(0);
    for (const variable of variables)
      expect((await run(await shell(`cat "$${variable}/${name}"`))).stdout).toBe("kept\n");
    const overridden = await sandbox.spawn("/bin/sh", { args: ["-c", "printenv npm_config_cache"], env: { npm_config_cache: "/elsewhere" } });
    expect((await run(overridden)).stdout).toBe("/elsewhere\n");
    expect(await tree(home)).toEqual(before);
  } finally {
    process.env.HOME = saved;
    await rm(home, { recursive: true, force: true });
  }
});

const NPM = join(dirname(process.execPath), "npm");

it.runIf(SUPPORTED && existsSync(NPM))("lets npm fill its cache without writing the host's", async () => {
  const home = await mkdtemp(join(homedir(), ".beavory-fake-home-"));
  const saved = process.env.HOME;
  try {
    await mkdir(join(home, ".npm"));
    const before = await tree(home);
    await mkdir(join(root, "probe"));
    await writeFile(join(root, "probe", "package.json"), JSON.stringify({ name: "beavory-probe", version: "1.0.0" }));
    process.env.HOME = home;
    sandbox = new LocalSandbox({ root });
    const env = { PATH: `${dirname(process.execPath)}:${process.env.PATH}` };
    const npm = (command: string) => sandbox!.spawn("/bin/sh", { args: ["-c", `"${NPM}" ${command} 2>&1`], env });
    expect((await run(await npm("pack ./probe"))).exitCode).toBe(0);
    const added = await run(await npm("cache add ./beavory-probe-1.0.0.tgz"));
    expect(added.exitCode, added.stdout).toBe(0);
    expect((await run(await npm("cache ls"))).stdout).toContain("beavory-probe");
    expect(await tree(home)).toEqual(before);
  } finally {
    process.env.HOME = saved;
    await rm(home, { recursive: true, force: true });
  }
});

it("rejects a writableCaches that is not a boolean", () => {
  expect(() => new LocalSandbox({ root, writableCaches: "yes" as unknown as boolean })).toThrow(expect.objectContaining({
    code: "InvalidConfiguration",
    message: expect.stringContaining("writableCaches"),
  }));
});

it.runIf(SUPPORTED && process.platform === "linux")("hides host sockets under /run and WSL interop but keeps the rest of /run", async () => {
  sandbox = new LocalSandbox({ root });
  // find takes the type from the directory entry, which still says socket under a mask; test -S checks the file itself.
  const sockets = await run(await shell(`find /run/ /mnt/wsl -type s -exec sh -c 'for path; do [ -S "$path" ] && echo "$path"; done' sh {} + 2>/dev/null`));
  expect(sockets.stdout).toBe("");
  if (existsSync("/run/systemd/resolve"))
    expect((await run(await shell("test -d /run/systemd/resolve && echo visible"))).stdout).toBe("visible\n");
  if (existsSync("/etc/resolv.conf"))
    expect((await run(await shell("cat /etc/resolv.conf"))).stdout).toBe(await readFile("/etc/resolv.conf", "utf8"));
  if (existsSync("/run/WSL")) {
    const result = await run(await shell("/mnt/c/Windows/System32/cmd.exe /c echo beavory-interop"));
    expect(result.stdout).not.toContain("beavory-interop");
  }
});

const WSL_SHARED = "/mnt/wsl";

it.runIf(SUPPORTED && process.platform === "linux" && existsSync(WSL_SHARED))("cannot reach a host socket created under a hidden directory after the command started", async () => {
  sandbox = new LocalSandbox({ root });
  const directory = join(WSL_SHARED, `beavory-late-${randomUUID()}`);
  const socket = join(directory, "late.sock");
  const host = createSocketServer((connection) => connection.end());
  const child = await sandbox.spawn(process.execPath, {
    args: ["-e", `
    process.stdout.write("ready\\n");
    process.stdin.once("data", () => {
      const connection = require("node:net").connect(process.argv[1]);
      connection.on("connect", () => { process.stdout.write("CONNECTED\\n"); connection.destroy(); process.exit(); });
      connection.on("error", (error) => { process.stdout.write(error.code + "\\n"); process.exit(); });
    });`, socket]
  });
  try {
    const reader = child.stdout.getReader();
    expect(new TextDecoder().decode((await reader.read()).value)).toBe("ready\n");
    await mkdir(directory);
    await new Promise<void>((done) => host.listen(socket, done));
    const writer = child.stdin.getWriter();
    await writer.write(new TextEncoder().encode("go\n"));
    let output = "";
    for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) output += new TextDecoder().decode(chunk.value);
    expect(output).not.toBe("");
    expect(output).not.toContain("CONNECTED");
  } finally {
    host.close();
    await rm(directory, { recursive: true, force: true });
  }
});

it.runIf(SUPPORTED)("removes its temporary directory on close even when commands made parts of it read-only", async () => {
  const name = `beavory-locked-${randomUUID()}`;
  sandbox = new LocalSandbox({ root });
  expect((await run(await shell(`touch "\${TMPDIR:-/tmp}/${name}"`))).exitCode).toBe(0);
  const temporary = tmpdir();
  const owners = (await readdir(temporary)).filter((entry) => existsSync(join(temporary, entry, name)));
  expect(owners).toHaveLength(1);
  // Go makes its module cache read-only; a command may also lock the whole directory.
  const lock = 'mkdir -p "$GOMODCACHE/m@v1/sub" && touch "$GOMODCACHE/m@v1/sub/file" && chmod -R a-w "$GOMODCACHE/m@v1" && chmod 000 "${TMPDIR:-/tmp}"';
  expect((await run(await shell(lock))).exitCode).toBe(0);
  await sandbox.close();
  expect(existsSync(join(temporary, owners[0]!))).toBe(false);
});

it.runIf(SUPPORTED)("adds at most one exit listener however many sandboxes are open", async () => {
  const warnings: Error[] = [];
  const onWarning = (warning: Error) => warnings.push(warning);
  process.on("warning", onWarning);
  const before = process.listenerCount("exit");
  const sandboxes = Array.from({ length: 20 }, () => new LocalSandbox({ root, allowedDomains: ["localhost"] }));
  try {
    await Promise.all(sandboxes.map((each) => each.start()));
    expect(process.listenerCount("exit") - before).toBeLessThanOrEqual(1);
    await new Promise((done) => setImmediate(done));
    expect(warnings.filter(({ name }) => name === "MaxListenersExceededWarning")).toEqual([]);
  } finally {
    process.off("warning", onWarning);
    await Promise.all(sandboxes.map((each) => each.close()));
  }
});

it("pins .git and keeps its hooks, config and info read-only in the bubblewrap options and the macOS profile", async () => {
  await mkdir(join(root, ".git", "hooks"), { recursive: true });
  await mkdir(join(root, ".git", "info"));
  await writeFile(join(root, ".git", "config"), "");
  const git = join(realpathSync(root), ".git");
  const [hooks, config, info] = ["hooks", "config", "info"].map((name) => join(git, name));
  expect(gitOptions(realpathSync(root))).toEqual(["--bind", git, git, "--ro-bind", hooks, hooks, "--ro-bind", config, config, "--ro-bind", info, info]);
  expect(gitProfile(realpathSync(root))).toEqual({
    parameters: { GIT0: git, GIT1: hooks, GIT2: config, GIT3: info },
    rules: ['(deny file-write* (literal (param "GIT0")) (subpath (param "GIT1")) (literal (param "GIT2")) (subpath (param "GIT3")))'],
  });
});

it("keeps a .git file, which names the git directory, read-only, and adds nothing without .git", async () => {
  expect(gitOptions(realpathSync(root))).toEqual([]);
  expect(gitProfile(realpathSync(root))).toEqual({ parameters: {}, rules: [] });
  await writeFile(join(root, ".git"), "gitdir: /elsewhere\n");
  const git = join(realpathSync(root), ".git");
  expect(gitOptions(realpathSync(root))).toEqual(["--ro-bind", git, git]);
  expect(gitProfile(realpathSync(root)).rules).toEqual(['(deny file-write* (literal (param "GIT0")))']);
});
