import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { homedir, networkInterfaces } from "node:os";
import { join, posix } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Sandbox, SandboxProcess } from "../types.js";

export type SandboxFactory = (options: { root: string; denyRead: string[] }) => Sandbox | Promise<Sandbox>;

// Outside the temporary directory, which a local sandbox may write to.
const DIRECTORY_PREFIX = ".tessar-sandbox-conformance-";
const DENIED_DIRECTORY = "secret";
const SECRET = "private";
const HOST_REPLY = "hello from host";
const LOOPBACK = "127.0.0.1";
const ANY_ADDRESS = "0.0.0.0";
// Generous so container sandboxes can pull an image in start().
const CASE_TIMEOUT_MS = 120_000;
const KILL_DEADLINE_MS = 5_000;
const MARKER_DELAY_SECONDS = 1;
const MARKER_WAIT_MS = 2_500;
const FETCH_TIMEOUT_MS = 3_000;
const RESTART_REQUIRED = "SandboxRestartRequired";
const NOT_FOUND = "ENOENT";

async function output(child: SandboxProcess) {
  await child.stdin.close().catch(() => undefined);
  const [stdout, stderr, exit] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { stdout, stderr, exit };
}

async function readBack(sandbox: Sandbox, path: string): Promise<string | undefined> {
  try {
    if (sandbox.location === "local") return await readFile(join(sandbox.hostRoot!, path), "utf8");
    return new TextDecoder().decode(await sandbox.files!.read(posix.join(sandbox.root, path)));
  } catch {
    return undefined;
  }
}

/** Registers the Vitest cases every Sandbox must pass. `create` receives a fresh project directory and the paths to deny. */
export function sandboxConformance(name: string, create: SandboxFactory): void {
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

    async function open(start = true): Promise<Sandbox> {
      sandbox = await create({ root, denyRead: [DENIED_DIRECTORY] });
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

    it("adds env to a base environment that keeps PATH", async () => {
      const current = await open();
      const { stdout, exit } = await output(await shell(current, 'echo "$TESSAR_X" && command -v sh', { TESSAR_X: "1" }));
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

    it("shows files written in root at the same relative path", async () => {
      const current = await open();
      expect((await output(await shell(current, "mkdir -p sub && echo hello > sub/a.txt"))).exit.exitCode).toBe(0);
      expect(await readBack(current, "sub/a.txt")).toBe("hello\n");
    }, CASE_TIMEOUT_MS);

    it("writes nothing to the host outside root", async () => {
      const current = await open();
      const probe = `tessar-probe-${randomUUID()}`;
      try {
        await output(await shell(current, `echo out > ../outside.txt; echo out > "$HOME/${probe}"`));
        if (current.location === "local") {
          await expect(readFile(join(directory, "outside.txt"))).rejects.toHaveProperty("code", NOT_FOUND);
        } else {
          expect(await readBack(current, "../outside.txt")).toBeUndefined();
        }
        await expect(readFile(join(homedir(), probe))).rejects.toHaveProperty("code", NOT_FOUND);
      } finally {
        await rm(join(homedir(), probe), { force: true });
      }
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
        const hosts = [LOOPBACK, ...(external ? [external] : [])];
        const urls = hosts.map((host) => `http://${host}:${port}/`).join(" ");
        const fetchAll = `node -e 'Promise.all(process.argv.slice(1).map((url) => fetch(url, { signal: AbortSignal.timeout(${FETCH_TIMEOUT_MS}) }).then((reply) => reply.text(), () => ""))).then((texts) => console.log(texts.join("")))' ${urls}`;
        const tcpAll = hosts.map((host) => `(exec 3<>/dev/tcp/${host}/${port} && printf 'GET / HTTP/1.0\\r\\n\\r\\n' >&3 && cat <&3)`).join("; ");
        const current = await open();
        const { stdout } = await output(await shell(current, `if command -v node >/dev/null 2>&1; then ${fetchAll}; else ${tcpAll}; fi`));
        expect(stdout).not.toContain(HOST_REPLY);
        expect(requests).toBe(0);
      } finally {
        server.closeAllConnections();
        await new Promise<void>((done) => server.close(() => done()));
      }
    }, CASE_TIMEOUT_MS);

    it("hides .env files and denied paths, including ones created after start", async () => {
      await writeFile(join(root, ".env"), `TOKEN=${SECRET}`);
      await mkdir(join(root, DENIED_DIRECTORY));
      await writeFile(join(root, DENIED_DIRECTORY, "key"), `${SECRET} key`);
      const current = await open();
      const early = await output(await shell(current, `cat .env ${DENIED_DIRECTORY}/key; ls ${DENIED_DIRECTORY}`));
      expect(early.stdout).not.toContain(SECRET);
      expect(early.stdout).not.toContain("key");
      await writeFile(join(root, ".env.local"), `LATE=${SECRET}`);
      const late = await shell(current, "cat .env.local").then(output, (error: unknown) => ({ error }));
      if ("error" in late) expect(late.error).toMatchObject({ code: RESTART_REQUIRED });
      else expect(late.stdout).not.toContain(SECRET);
    }, CASE_TIMEOUT_MS);

    it("kills the whole process tree", async () => {
      const current = await open();
      const child = await shell(current, `(sleep ${MARKER_DELAY_SECONDS} && echo late > marker.txt) & echo started; sleep 30`);
      const reader = child.stdout.getReader();
      expect(new TextDecoder().decode((await reader.read()).value)).toContain("started");
      reader.releaseLock();
      const started = Date.now();
      await child.kill();
      await child.exited;
      expect(Date.now() - started).toBeLessThan(KILL_DEADLINE_MS);
      await new Promise((done) => setTimeout(done, MARKER_WAIT_MS));
      expect(await readBack(current, "marker.txt")).toBeUndefined();
    }, CASE_TIMEOUT_MS);

    it("shares one start between concurrent calls", async () => {
      const current = await open(false);
      await Promise.all([current.start(), current.start()]);
      expect((await output(await shell(current, "exit 0"))).exit.exitCode).toBe(0);
    }, CASE_TIMEOUT_MS);
  });
}
