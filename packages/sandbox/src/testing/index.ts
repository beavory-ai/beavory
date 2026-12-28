import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { createServer as createSocketServer } from "node:net";
import { homedir, networkInterfaces, tmpdir } from "node:os";
import { join, posix } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Sandbox, SandboxProcess, SandboxProvider } from "../types.js";

export type SandboxFactory = (options: { root: string; denyRead: string[]; allowedDomains: string[]; deniedDomains: string[] }) => Sandbox | Promise<Sandbox>;

export interface SandboxConformanceOptions {
  /** false skips the allowedDomains and deniedDomains cases, for a sandbox without allow-listing. Default true. */
  allowedDomains?: boolean;
  /** How a command inside the sandbox names the host machine. Default "localhost". */
  hostName?: string;
}

// Outside the temporary directory, which a local sandbox may write to.
const DIRECTORY_PREFIX = ".beavory-sandbox-conformance-";
const DENIED_DIRECTORY = "secret";
const SECRET = "private";
const HOST_REPLY = "hello from host";
const DEFAULT_HOST_NAME = "localhost";
// The only host allowed in the refusal check: the allow-list is non-empty but leaves the host machine out. It never resolves (RFC 2606).
const DENIED_HOST = "denied.invalid";
const ANY_HOST = "*";
const COMMAND_DIRECTORY = "sub";
const MISSING_DIRECTORY = "missing";
// Links a command creates in root: one to a directory inside root, one leading out of it.
const INNER_LINK = "inner";
const ESCAPING_LINK = "escape";
// A shell's exec would read it as an option.
const DASH_PROGRAM = "-l";
const MISSING_PROGRAM_PREFIX = "beavory-missing-";
const LOOPBACK = "127.0.0.1";
const ANY_ADDRESS = "0.0.0.0";
// Generous so container sandboxes can pull an image in start().
const CASE_TIMEOUT_MS = 120_000;
const KILL_DEADLINE_MS = 5_000;
const MARKER_DELAY_SECONDS = 1;
const MARKER_WAIT_MS = 2_500;
// Long enough that the command has exited and kill() returned before the background process writes.
const BACKGROUND_DELAY_SECONDS = 3;
const PROBE_TIMEOUT_SECONDS = 3;
const PROBE_SOCKET_PREFIX = "beavory-conformance-socket-";
const PROBE_SOCKET = "probe.sock";
// Printed by a probe script when the sandbox has none of the tools it tries.
const NO_PROBE_TOOL = "BEAVORY_NO_PROBE_TOOL";
const COMMAND_NOT_FOUND_EXIT = 127;
const SIGKILL_EXIT = 137;
const SIGTERM_EXIT = 143;
const RESTART_REQUIRED = "SandboxRestartRequired";
const SANDBOX_CLOSED = "SandboxClosed";
const SANDBOX_UNAVAILABLE = "SandboxUnavailable";
const INVALID_CONFIGURATION = "InvalidConfiguration";
const NOT_FOUND = "ENOENT";
const FILE = "a dir/one file";
const ISO_TIME = /^\d{4}-\d\d-\d\dT/;
// More than one buffer of a pipe or socket.
const BINARY_BYTES = 300_000;
const INPUT_BYTES = 1024 * 1024;
const GIT_HOOKS = ".git/hooks";
const GIT_INFO = ".git/info";
const GIT_CONFIG = ".git/config";
const GIT_CONFIG_TEXT = "[core]\n\tbare = false\n";

async function output(child: SandboxProcess) {
  await child.stdin.close().catch(() => undefined);
  const [stdout, stderr, exit] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { stdout, stderr, exit };
}

/** Runs a probe script and fails the case when the sandbox has no tool to probe with: a conformance case must not pass untested. */
async function probe(sandbox: Sandbox, script: string, tools: string) {
  const result = await output(await sandbox.spawn("sh", { args: ["-c", script] }));
  if (result.stdout.includes(NO_PROBE_TOOL)) throw new Error(`The sandbox has none of ${tools} to run this check with; add one to its image`);
  return result;
}

async function readBack(sandbox: Sandbox, path: string): Promise<string | undefined> {
  try {
    if (sandbox.location === "local") return await readFile(join(sandbox.hostRoot!, path), "utf8");
    return new TextDecoder().decode(await sandbox.files!.read(posix.join(sandbox.root, path)));
  } catch {
    return undefined;
  }
}

/**
 * Registers the Vitest cases every Sandbox must pass. `create` receives a fresh project directory, the paths to deny
 * and the hosts to allow and refuse (none except in the allowedDomains and deniedDomains cases).
 */
export function sandboxConformance(name: string, create: SandboxFactory, options: SandboxConformanceOptions = {}): void {
  describe(name, () => {
    let directory: string, root: string;
    let sandbox: Sandbox | undefined;

    beforeEach(async () => {
      directory = await mkdtemp(join(homedir(), DIRECTORY_PREFIX));
      root = join(directory, "root");
      await mkdir(root);
    });

    afterEach(async () => {
      await sandbox?.close();
      sandbox = undefined;
      await rm(directory, { recursive: true, force: true });
    }, CASE_TIMEOUT_MS);

    async function open(start = true, allowedDomains: string[] = [], deniedDomains: string[] = []): Promise<Sandbox> {
      sandbox = await create({ root, denyRead: [DENIED_DIRECTORY], allowedDomains, deniedDomains });
      if (start) await sandbox.start();
      return sandbox;
    }

    const shell = (current: Sandbox, command: string, env?: Record<string, string>) =>
      current.spawn("sh", { args: ["-c", command], ...(env ? { env } : {}) });

    it("runs in root and reports output and the exit code", async () => {
      const current = await open();
      const { stdout, stderr, exit } = await output(await shell(current, "pwd; echo out; echo err >&2; exit 3"));
      expect(stdout.trim().split("\n")).toEqual([current.root, "out"]);
      expect(stderr.trim()).toBe("err");
      expect(exit).toEqual({ exitCode: 3, signal: null });
    }, CASE_TIMEOUT_MS);

    it("passes all input to a command, however large, and its end", async () => {
      const current = await open();
      const input = new Uint8Array(INPUT_BYTES).fill(1);
      // More than one, since losing the end of input depends on timing.
      const counts = await Promise.all([INPUT_BYTES, INPUT_BYTES / 4, INPUT_BYTES / 16].map(async (size) => {
        const child = await current.spawn("wc", { args: ["-c"] });
        const writer = child.stdin.getWriter();
        for (let start = 0; start < INPUT_BYTES; start += size) await writer.write(input.subarray(start, start + size));
        await writer.close();
        return Number(await new Response(child.stdout).text());
      }));
      expect(counts).toEqual([INPUT_BYTES, INPUT_BYTES, INPUT_BYTES]);
    }, CASE_TIMEOUT_MS);

    it("keeps the output of a command that ends without reading its input", async () => {
      const current = await open();
      const outputs = await Promise.all(Array.from({ length: 5 }, async () => {
        const child = await current.spawn("sh", { args: ["-c", "head -c 100000 /dev/zero | tr '\\0' x"] });
        const writer = child.stdin.getWriter();
        // Fails or not, depending on when the command ends.
        const written = writer.write(new Uint8Array(INPUT_BYTES)).then(() => writer.close()).catch(() => undefined);
        const text = await new Response(child.stdout).text().catch((error: unknown) => String(error));
        await Promise.all([written, child.exited]);
        return text.length;
      }));
      expect(outputs).toEqual(outputs.map(() => 100_000));
    }, CASE_TIMEOUT_MS);

    it("runs in a cwd inside root and rejects one outside or missing, also through a link", async () => {
      const current = await open();
      const setup = `mkdir ${COMMAND_DIRECTORY} && ln -s ${COMMAND_DIRECTORY} ${INNER_LINK} && ln -s / ${ESCAPING_LINK}`;
      expect((await output(await shell(current, setup))).exit.exitCode).toBe(0);
      const expected = posix.join(current.root, COMMAND_DIRECTORY);
      for (const cwd of [COMMAND_DIRECTORY, expected, INNER_LINK])
        expect((await output(await current.spawn("sh", { args: ["-c", "pwd -P"], cwd }))).stdout.trim()).toBe(expected);
      for (const cwd of ["..", "/", MISSING_DIRECTORY, ESCAPING_LINK, `${ESCAPING_LINK}/tmp`])
        await expect(current.spawn("sh", { args: ["-c", "pwd"], cwd })).rejects.toMatchObject({ code: INVALID_CONFIGURATION });
    }, CASE_TIMEOUT_MS);

    it("a missing program exits 127 and a program name starting with - is rejected", async () => {
      const current = await open();
      const { exit } = await output(await current.spawn(`${MISSING_PROGRAM_PREFIX}${randomUUID()}`));
      expect(exit.exitCode).toBe(COMMAND_NOT_FOUND_EXIT);
      await expect(current.spawn(DASH_PROGRAM)).rejects.toMatchObject({ code: INVALID_CONFIGURATION });
    }, CASE_TIMEOUT_MS);

    it("adds env to a base environment that keeps PATH", async () => {
      const current = await open();
      const { stdout, exit } = await output(await shell(current, 'printenv PATH >/dev/null && echo "$BEAVORY_X" && command -v sh', { BEAVORY_X: "1" }));
      expect(exit.exitCode).toBe(0);
      expect(stdout.split("\n")[0]).toBe("1");
    }, CASE_TIMEOUT_MS);

    it("connects stdin both ways", async () => {
      const current = await open();
      const child = await current.spawn("cat");
      const writer = child.stdin.getWriter();
      await writer.write(new TextEncoder().encode("ping\n"));
      await writer.close();
      expect(await new Response(child.stdout).text()).toBe("ping\n");
      expect((await child.exited).exitCode).toBe(0);
    }, CASE_TIMEOUT_MS);

    it("keeps output flowing after stdin closes", async () => {
      const current = await open();
      const child = await shell(current, `cat; sleep ${MARKER_DELAY_SECONDS}; echo after`);
      const writer = child.stdin.getWriter();
      // An empty write must not end the input.
      await writer.write(new Uint8Array(0));
      await writer.write(new TextEncoder().encode("input\n"));
      await writer.close();
      expect(await new Response(child.stdout).text()).toBe("input\nafter\n");
      expect((await child.exited).exitCode).toBe(0);
    }, CASE_TIMEOUT_MS);

    it("shows files written in root at the same relative path", async () => {
      const current = await open();
      expect((await output(await shell(current, "mkdir -p sub && echo hello > sub/a.txt"))).exit.exitCode).toBe(0);
      expect(await readBack(current, "sub/a.txt")).toBe("hello\n");
    }, CASE_TIMEOUT_MS);

    it("writes nothing to the host outside root", async () => {
      const current = await open();
      const probeName = `beavory-probe-${randomUUID()}`;
      try {
        await output(await shell(current, `echo out > ../outside.txt; echo out > "$HOME/${probeName}"`));
        if (current.location === "local") {
          await expect(readFile(join(directory, "outside.txt"))).rejects.toHaveProperty("code", NOT_FOUND);
        } else {
          expect(await readBack(current, "../outside.txt")).toBeUndefined();
        }
        await expect(readFile(join(homedir(), probeName))).rejects.toHaveProperty("code", NOT_FOUND);
      } finally {
        await rm(join(homedir(), probeName), { force: true });
      }
    }, CASE_TIMEOUT_MS);

    it("keeps files in the temporary directory between commands", async () => {
      const current = await open();
      // TMPDIR, because a macOS sandbox cannot give each sandbox its own /tmp.
      const path = `"\${TMPDIR:-/tmp}/beavory-kept-${randomUUID()}"`;
      expect((await output(await shell(current, `echo kept > ${path}`))).exit.exitCode).toBe(0);
      expect((await output(await shell(current, `cat ${path}`))).stdout).toBe("kept\n");
    }, CASE_TIMEOUT_MS);

    it("has no network", async () => {
      let requests = 0;
      const server: Server = createServer((_request, response) => {
        requests++;
        response.end(HOST_REPLY);
      });
      await new Promise<void>((done) => server.listen(0, ANY_ADDRESS, done));
      try {
        const { port } = server.address() as { port: number };
        const external = Object.values(networkInterfaces()).flat().find((address) => address?.family === "IPv4" && !address.internal)?.address;
        const addresses = [LOOPBACK, ...(external ? [external] : [])];
        const hosts = addresses.join(" ");
        const urls = addresses.map((host) => `http://${host}:${port}/`).join(" ");
        const request = "printf 'GET / HTTP/1.0\\r\\n\\r\\n'";
        const script = [
          `if command -v node >/dev/null 2>&1; then node -e 'Promise.all(process.argv.slice(1).map((url) => fetch(url, { signal: AbortSignal.timeout(${PROBE_TIMEOUT_SECONDS * 1000}) }).then((reply) => reply.text(), () => ""))).then((texts) => console.log(texts.join("")))' ${urls}`,
          `elif command -v bash >/dev/null 2>&1; then for host in ${hosts}; do bash -c "exec 3<>/dev/tcp/$host/${port} && ${request} >&3 && cat <&3"; done`,
          `elif command -v curl >/dev/null 2>&1; then for url in ${urls}; do curl -s --max-time ${PROBE_TIMEOUT_SECONDS} "$url"; done`,
          `elif command -v wget >/dev/null 2>&1; then for url in ${urls}; do wget -q -T ${PROBE_TIMEOUT_SECONDS} -O - "$url"; done`,
          `elif command -v nc >/dev/null 2>&1; then for host in ${hosts}; do ${request} | nc -w ${PROBE_TIMEOUT_SECONDS} "$host" ${port}; done`,
          `else echo ${NO_PROBE_TOOL}; fi`,
        ].join("; ");
        const { stdout } = await probe(await open(), script, "node, bash, curl, wget or nc");
        expect(stdout).not.toContain(HOST_REPLY);
        expect(requests).toBe(0);
      } finally {
        server.closeAllConnections();
        await new Promise<void>((done) => server.close(() => done()));
      }
    }, CASE_TIMEOUT_MS);

    /** Runs `check` with the host machine's name, a request to a server on it, and how many requests arrived. */
    async function withHostServer(check: (hostName: string, get: (current: Sandbox) => Promise<string>, requests: () => number) => Promise<void>): Promise<void> {
      let requests = 0;
      const server: Server = createServer((_request, response) => {
        requests++;
        response.end(HOST_REPLY);
      });
      await new Promise<void>((done) => server.listen(0, ANY_ADDRESS, done));
      try {
        const { port } = server.address() as { port: number };
        const hostName = options.hostName ?? DEFAULT_HOST_NAME;
        const url = `http://${hostName}:${port}/`;
        // The tools read the sandbox's proxy variables; Node's fetch only with NODE_USE_ENV_PROXY.
        const get = async (current: Sandbox) => (await probe(current, [
          `if command -v curl >/dev/null 2>&1; then curl -s --max-time ${PROBE_TIMEOUT_SECONDS} "${url}"`,
          `elif command -v wget >/dev/null 2>&1; then wget -q -T ${PROBE_TIMEOUT_SECONDS} -O - "${url}"`,
          `elif command -v node >/dev/null 2>&1; then NODE_USE_ENV_PROXY=1 node -e 'fetch(process.argv[1], { signal: AbortSignal.timeout(${PROBE_TIMEOUT_SECONDS * 1000}) }).then((reply) => reply.text(), () => "").then((text) => console.log(text))' "${url}"`,
          `else echo ${NO_PROBE_TOOL}; fi`,
        ].join("; "), "curl, wget or node")).stdout;
        await check(hostName, get, () => requests);
      } finally {
        server.closeAllConnections();
        await new Promise<void>((done) => server.close(() => done()));
      }
    }

    it.skipIf(options.allowedDomains === false)("allowedDomains lets listed hosts through and blocks others", () => withHostServer(async (hostName, get, requests) => {
      const allowed = await open(true, [hostName]);
      expect(await get(allowed)).toContain(HOST_REPLY);
      await allowed.close();
      // A reachable host left off a non-empty list: a proxy that forwards every host, or a sandbox that opens the network once any domain is allowed, reaches it.
      const before = requests();
      expect(await get(await open(true, [DENIED_HOST]))).not.toContain(HOST_REPLY);
      expect(requests()).toBe(before);
    }), CASE_TIMEOUT_MS);

    it.skipIf(options.allowedDomains === false)("deniedDomains wins over allowedDomains, and * leaves the host machine out", () => withHostServer(async (hostName, get, requests) => {
      // Reachable when listed beside *, so the refusals below come from the rules.
      const listed = await open(true, [ANY_HOST, hostName]);
      expect(await get(listed)).toContain(HOST_REPLY);
      await listed.close();
      const before = requests();
      const denied = await open(true, [ANY_HOST, hostName], [hostName]);
      expect(await get(denied)).not.toContain(HOST_REPLY);
      await denied.close();
      expect(await get(await open(true, [ANY_HOST]))).not.toContain(HOST_REPLY);
      expect(requests()).toBe(before);
    }), CASE_TIMEOUT_MS);

    it.skipIf(process.platform === "win32")("cannot reach host Unix sockets in the temporary directory", async () => {
      let connections = 0;
      const server = createSocketServer((socket) => {
        connections++;
        // Drain the probe's bytes so the connection can finish and close() returns.
        socket.resume().end(HOST_REPLY);
      });
      const socketDirectory = await mkdtemp(join(tmpdir(), PROBE_SOCKET_PREFIX));
      const socket = join(socketDirectory, PROBE_SOCKET);
      await new Promise<void>((done) => server.listen(socket, done));
      try {
        const script = [
          `if command -v node >/dev/null 2>&1; then node -e 'const s = require("node:net").connect(process.argv[1]); s.on("connect", () => s.end("ping")); s.on("data", (data) => process.stdout.write(data)); s.on("error", () => {})' "${socket}"`,
          `elif command -v python3 >/dev/null 2>&1; then python3 -c 'import socket, sys; s = socket.socket(socket.AF_UNIX); s.connect(sys.argv[1]); s.sendall(b"ping"); print(s.recv(100).decode())' "${socket}"`,
          `elif command -v curl >/dev/null 2>&1; then curl -s --max-time ${PROBE_TIMEOUT_SECONDS} --unix-socket "${socket}" http://localhost/`,
          `elif command -v nc >/dev/null 2>&1; then printf ping | nc -U -w ${PROBE_TIMEOUT_SECONDS} "${socket}"`,
          `else echo ${NO_PROBE_TOOL}; fi`,
        ].join("; ");
        const { stdout } = await probe(await open(), script, "node, python3, curl or nc");
        expect(stdout).not.toContain(HOST_REPLY);
        expect(connections).toBe(0);
      } finally {
        await new Promise<void>((done) => server.close(() => done()));
        await rm(socketDirectory, { recursive: true, force: true });
      }
    }, CASE_TIMEOUT_MS);

    it("stat, read and write work on the files commands see", async () => {
      const { files, ...current } = await open().then((opened) => ({ files: opened.files, spawn: opened.spawn.bind(opened), root: opened.root, location: opened.location }));
      // Optional for a local sandbox, whose files are on the host.
      if (!files) return expect(current.location).toBe("local");
      const text = (data: Uint8Array) => new TextDecoder().decode(data);
      const bytes = (value: string) => new TextEncoder().encode(value);
      const run = async (command: string) => (await output(await current.spawn("sh", { args: ["-c", command] }))).stdout;
      expect(await files.stat(FILE)).toBeUndefined();
      await files.write(FILE, bytes("hello"));
      expect(await run(`cat '${FILE}'`)).toBe("hello");
      expect(await files.stat(FILE)).toMatchObject({ path: posix.join(current.root, FILE), type: "file", size: 5, modified: expect.stringMatching(ISO_TIME) });
      expect(await files.stat(posix.dirname(FILE))).toMatchObject({ type: "directory" });
      // Relative and absolute paths name the same file.
      expect(text(await files.read(posix.join(current.root, FILE)))).toBe("hello");
      expect(text(await files.read(FILE, { offset: 1, length: 3 }))).toBe("ell");
      expect(text(await files.read(FILE, { offset: 4, length: 100 }))).toBe("o");
      expect(text(await files.read(FILE, { offset: 9, length: 1 }))).toBe("");
      await run(`chmod 750 '${FILE}'; ln -s '${posix.join(current.root, FILE)}' link`);
      // Through a link: the file it names changes, keeps its permissions, and the link stays.
      await files.write("link", bytes("new"));
      expect(await run(`stat -c %a '${FILE}'; cat '${FILE}'; [ -L link ] && echo linked; ls -A '${posix.dirname(FILE)}' | wc -l`)).toMatch(/^750\nnewlinked\n\s*1\n$/);
      expect((await files.stat("link"))?.path).toBe(posix.join(current.root, FILE));
      const binary = Uint8Array.from({ length: BINARY_BYTES }, (_value, index) => index % 251);
      await files.write("binary", binary);
      expect(Buffer.compare(await files.read("binary"), binary)).toBe(0);
      await files.write("empty", new Uint8Array());
      expect((await files.stat("empty"))?.size).toBe(0);
      await files.write("created", bytes("first"), { create: true });
      await expect(files.write("created", binary, { create: true })).rejects.toMatchObject({ code: "EEXIST" });
      expect(text(await files.read("created"))).toBe("first");
      const created = await Promise.allSettled(["a", "b", "c"].map((value) => files.write("race", bytes(value), { create: true })));
      expect(created.filter(({ status }) => status === "fulfilled")).toHaveLength(1);
      await expect(files.read(MISSING_DIRECTORY)).rejects.toMatchObject({ code: NOT_FOUND });
      await expect(files.read(".")).rejects.toMatchObject({ code: "EISDIR" });
      await expect(files.write(posix.dirname(FILE), binary)).rejects.toMatchObject({ code: "EISDIR" });
    }, CASE_TIMEOUT_MS);

    it("hides .env files and denied paths, including ones created after start", async ({ skip }) => {
      await writeFile(join(root, ".env"), `TOKEN=${SECRET}`);
      await mkdir(join(root, DENIED_DIRECTORY));
      await writeFile(join(root, DENIED_DIRECTORY, "key"), `${SECRET} key`);
      const current = await open();
      if (current.location === "remote") skip("A remote sandbox has no files of the host to hide");
      const early = await output(await shell(current, `cat .env ${DENIED_DIRECTORY}/key; ls ${DENIED_DIRECTORY}`));
      expect(early.stdout).not.toContain(SECRET);
      expect(early.stdout).not.toContain("key");
      await writeFile(join(root, ".env.local"), `LATE=${SECRET}`);
      const late = await shell(current, "cat .env.local").then(output, (error: unknown) => ({ error }));
      if ("error" in late) expect(late.error).toMatchObject({ code: RESTART_REQUIRED });
      else expect(late.stdout).not.toContain(SECRET);
    }, CASE_TIMEOUT_MS);

    it("keeps git hooks, config and info read-only and .git in place, but the rest of .git writable", async ({ skip }) => {
      for (const directory of [GIT_HOOKS, GIT_INFO]) await mkdir(join(root, directory), { recursive: true });
      await writeFile(join(root, GIT_CONFIG), GIT_CONFIG_TEXT);
      const current = await open();
      if (current.location === "remote") skip("The host's git never runs in a remote sandbox's files");
      await output(await shell(current, [
        `echo planted > ${GIT_HOOKS}/post-checkout`, `echo planted >> ${GIT_CONFIG}`, `echo planted > ${GIT_INFO}/attributes`,
        `rm -rf ${GIT_HOOKS} ${GIT_CONFIG}`, "mv .git .git-moved",
      ].join("; ")));
      expect(await readBack(current, `${GIT_HOOKS}/post-checkout`)).toBeUndefined();
      expect(await readBack(current, `${GIT_INFO}/attributes`)).toBeUndefined();
      expect(await readBack(current, GIT_CONFIG)).toBe(GIT_CONFIG_TEXT);
      expect(await readBack(current, ".git-moved/config")).toBeUndefined();
      expect((await output(await shell(current, "echo ref > .git/HEAD"))).exit.exitCode).toBe(0);
      expect(await readBack(current, ".git/HEAD")).toBe("ref\n");
    }, CASE_TIMEOUT_MS);

    it("kills the whole process tree", async () => {
      const current = await open();
      const child = await shell(current, `(sleep ${MARKER_DELAY_SECONDS} && echo late > marker.txt) & echo started; sleep 30`);
      const reader = child.stdout.getReader();
      expect(new TextDecoder().decode((await reader.read()).value)).toContain("started");
      reader.releaseLock();
      const started = Date.now();
      await child.kill();
      expect(await child.exited).toEqual({ exitCode: SIGKILL_EXIT, signal: null });
      expect(Date.now() - started).toBeLessThan(KILL_DEADLINE_MS);
      await new Promise((done) => setTimeout(done, MARKER_WAIT_MS));
      expect(await readBack(current, "marker.txt")).toBeUndefined();
    }, CASE_TIMEOUT_MS);

    it("kills what a command left in the background after it exited", async () => {
      const current = await open();
      // Output goes elsewhere so the command's streams, and so its exit, do not wait for the background process.
      const child = await shell(current, `(sleep ${BACKGROUND_DELAY_SECONDS} && echo late > marker.txt) >/dev/null 2>&1 &`);
      expect((await output(child)).exit.exitCode).toBe(0);
      await child.kill();
      await new Promise((done) => setTimeout(done, BACKGROUND_DELAY_SECONDS * 1000 + MARKER_WAIT_MS));
      expect(await readBack(current, "marker.txt")).toBeUndefined();
    }, CASE_TIMEOUT_MS);

    it("reports a command killed by a signal as 128 + the signal number", async () => {
      const current = await open();
      expect((await output(await shell(current, "kill -TERM $$"))).exit).toEqual({ exitCode: SIGTERM_EXIT, signal: null });
    }, CASE_TIMEOUT_MS);

    it("close kills running commands, is idempotent and refuses later work", async () => {
      const current = await open();
      const child = await shell(current, "sleep 30");
      const closing = Date.now();
      await Promise.all([current.close(), current.close()]);
      await child.exited;
      expect(Date.now() - closing).toBeLessThan(KILL_DEADLINE_MS);
      // Closed wins over every other refusal.
      for (const spawn of [() => current.spawn("true"), () => current.spawn("true", { cwd: ".." }), () => current.spawn(DASH_PROGRAM)])
        await expect(spawn()).rejects.toMatchObject({ code: SANDBOX_CLOSED });
      await expect(current.start()).rejects.toMatchObject({ code: SANDBOX_CLOSED });
      if (current.location === "remote") {
        await expect(current.files!.read(posix.join(current.root, COMMAND_DIRECTORY))).rejects.toMatchObject({ code: SANDBOX_CLOSED });
        await expect(current.files!.write(posix.join(current.root, COMMAND_DIRECTORY), new Uint8Array())).rejects.toMatchObject({ code: SANDBOX_CLOSED });
      }
    }, CASE_TIMEOUT_MS);

    it("shares one start between concurrent calls", async () => {
      const current = await open(false);
      await Promise.all([current.start(), current.start()]);
      expect((await output(await shell(current, "exit 0"))).exit.exitCode).toBe(0);
    }, CASE_TIMEOUT_MS);
  });
}

/**
 * Registers the Vitest cases every SandboxProvider must pass. `create` gives a provider that is a separate client of
 * the same machines on each call, as another process would be. Run `sandboxConformance` on what get() returns too.
 */
export function sandboxProviderConformance(name: string, create: () => SandboxProvider | Promise<SandboxProvider>): void {
  describe(name, () => {
    let provider: SandboxProvider, other: SandboxProvider;
    const names: string[] = [];
    const fresh = () => {
      const value = `conformance ${randomUUID()}`;
      names.push(value);
      return value;
    };
    const run = async (sandbox: Sandbox, command: string) => output(await sandbox.spawn("sh", { args: ["-c", command] }));

    beforeEach(async () => {
      [provider, other] = [await create(), await create()];
    });

    afterEach(async () => {
      await Promise.all(names.splice(0).map((value) => provider.remove(value)));
    }, CASE_TIMEOUT_MS);

    it("gives everyone asking for a name at once the same sandbox", async () => {
      const value = fresh();
      const sandboxes = await Promise.all([provider.get(value), other.get(value), provider.get(value), other.get(value)]);
      await run(sandboxes[0]!, "echo shared > file");
      for (const sandbox of sandboxes) expect((await run(sandbox, "cat file")).stdout).toBe("shared\n");
    }, CASE_TIMEOUT_MS);

    it("keeps names apart, whatever characters they hold", async () => {
      const base = fresh();
      const values = [base, base.toUpperCase(), `${base}/../x`, `${base} é|"'$(id)`];
      names.push(...values);
      const sandboxes = await Promise.all(values.map((value) => provider.get(value)));
      await run(sandboxes[0]!, "echo secret > file; echo secret > /tmp/file");
      for (const sandbox of sandboxes.slice(1)) expect((await run(sandbox, "cat file /tmp/file")).stdout).toBe("");
      const listed: string[] = [];
      let cursor: string | undefined;
      do {
        const page = await other.list({ limit: 2, ...(cursor === undefined ? {} : { cursor }) });
        expect(page.items.length).toBeLessThanOrEqual(2);
        listed.push(...page.items.map((item) => item.name));
        cursor = page.nextCursor;
      } while (cursor !== undefined);
      expect(listed.filter((value) => values.includes(value)).toSorted()).toEqual(values.toSorted());
    }, CASE_TIMEOUT_MS);

    it("close() ends only its own commands and leaves the sandbox to others", async () => {
      const value = fresh();
      const [mine, theirs] = [await provider.get(value), await other.get(value)];
      const [ending, staying] = [await mine.spawn("sleep", { args: ["60"] }), await theirs.spawn("sh", { args: ["-c", "sleep 3; echo done"] })];
      await mine.close();
      expect(await ending.exited).toEqual({ exitCode: SIGKILL_EXIT, signal: null });
      expect((await output(staying)).stdout).toBe("done\n");
      await expect(mine.spawn("true")).rejects.toMatchObject({ code: SANDBOX_CLOSED });
    }, CASE_TIMEOUT_MS);

    it("stop() keeps files, and using the sandbox again starts it", async () => {
      const value = fresh();
      const sandbox = await provider.get(value);
      await run(sandbox, "echo kept > file");
      const command = await sandbox.spawn("sleep", { args: ["60"] });
      await other.stop(value);
      expect((await command.exited).exitCode).not.toBe(0);
      const find = async () => (await provider.list({ limit: 200 })).items.find((item) => item.name === value);
      expect(await find()).toMatchObject({ status: "stopped", lastUsedAt: expect.stringMatching(ISO_TIME) });
      // The handle from before the stop still works.
      expect((await run(sandbox, "cat file")).stdout).toBe("kept\n");
      expect(await find()).toMatchObject({ status: "running" });
    }, CASE_TIMEOUT_MS);

    it("remove() deletes everything, and the name starts over", async () => {
      const value = fresh();
      const before = await provider.get(value);
      await run(before, "echo old > file");
      await other.remove(value);
      await expect(before.spawn("true")).rejects.toMatchObject({ code: SANDBOX_UNAVAILABLE });
      expect((await run(await provider.get(value), "cat file")).stdout).toBe("");
      const unknown = fresh();
      await provider.stop(unknown);
      await provider.remove(unknown);
      await provider.get(unknown);
      await Promise.all([provider.remove(unknown), other.remove(unknown)]);
    }, CASE_TIMEOUT_MS);

    it("rejects a name that is not a usable string", async () => {
      for (const value of ["", "a\0b", undefined, 5]) {
        await expect(provider.get(value as string)).rejects.toMatchObject({ code: INVALID_CONFIGURATION });
        await expect(provider.remove(value as string)).rejects.toMatchObject({ code: INVALID_CONFIGURATION });
      }
    });
  });
}
