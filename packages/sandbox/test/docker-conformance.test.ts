import { chmod, mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { createServer, request, type Server } from "node:http";
import { homedir, networkInterfaces } from "node:os";
import { join } from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { Engine } from "../src/docker/engine.js";
import { prepareImage } from "../src/docker/image.js";
import { DockerSandbox, type SandboxProcess } from "../src/index.js";
import { sandboxConformance } from "../src/testing/index.js";

const SOCKET = process.platform === "win32" ? "//./pipe/docker_engine" : "/var/run/docker.sock";
const PING_TIMEOUT_MS = 2_000;
const CASE_TIMEOUT_MS = 120_000;
const BUILD_TIMEOUT_MS = 600_000;
const KILL_DEADLINE_MS = 5_000;
const LABEL = "beavory.sandbox";
const TEST_LABEL = "beavory.test";
const IMAGE = "node:24-slim";
const PROBE_TIMEOUT_MS = 3_000;
const BAD_REQUEST = 400;
const FORBIDDEN = 403;
const SIGKILL_EXIT = 137;
const HOST_REPLY = "hello from host";
const PROXY_READY = "BEAVORY_PROXY_READY";
const LISTENING = "listening on ";
const OTHER_HOME = "/elsewhere";
const NO_PERMISSIONS = 0o000;
const OWNER_PERMISSIONS = 0o700;
const LINUX = "linux";
// The proxy container resolves this name to the host (Docker Desktop defines it; DockerSandbox adds it on Linux engines).
const HOST_NAME = "host.docker.internal";

/** Sends one Engine API request. */
function engine<T>(path: string, options: { method?: string; body?: unknown; timeoutMs?: number } = {}): Promise<{ status: number; text: string; json: () => T }> {
  return new Promise((done, fail) => {
    const outgoing = request({
      socketPath: SOCKET, path, method: options.method ?? "GET", headers: { "Content-Type": "application/json" },
      ...(options.timeoutMs ? { signal: AbortSignal.timeout(options.timeoutMs) } : {}),
    }, (incoming) => {
      let text = "";
      incoming.setEncoding("utf8").on("data", (chunk: string) => text += chunk).on("end", () =>
        done({ status: incoming.statusCode ?? 0, text, json: () => JSON.parse(text) as T }));
    });
    outgoing.on("error", fail).end(options.body === undefined ? undefined : JSON.stringify(options.body));
  });
}

// DockerSandbox runs Linux images; a Windows-containers engine (as on GitHub's Windows runners) cannot pull them.
const REACHABLE = await engine<{ Os?: string }>("/version", { timeoutMs: PING_TIMEOUT_MS })
  .then((reply) => reply.status === 200 && reply.json().Os === LINUX, () => false);

// The first build of the image takes longer than one case may.
beforeAll(async () => {
  if (REACHABLE) await prepareImage(new Engine(SOCKET));
}, BUILD_TIMEOUT_MS);

describe.runIf(REACHABLE)("DockerSandbox conformance", () => {
  sandboxConformance("DockerSandbox", (options) => new DockerSandbox(options), { hostName: HOST_NAME });
});

describe.runIf(REACHABLE)("DockerSandbox with Docker", () => {
  let directory: string;
  let sandbox: DockerSandbox | undefined;

  beforeEach(async () => {
    directory = await mkdtemp(join(homedir(), ".beavory-docker-test-"));
  });

  afterEach(async () => {
    await sandbox?.close();
    sandbox = undefined;
    await rm(directory, { recursive: true, force: true });
  }, CASE_TIMEOUT_MS);

  async function run(child: SandboxProcess) {
    await child.stdin.close().catch(() => undefined);
    const [stdout, exit] = await Promise.all([new Response(child.stdout).text(), child.exited, new Response(child.stderr).text()]);
    return { stdout: stdout.trim(), exitCode: exit.exitCode };
  }

  /** Starts a shell command and waits for its first output line. */
  async function started(current: DockerSandbox, command: string): Promise<SandboxProcess> {
    const child = await current.spawn("sh", { args: ["-c", command] });
    const reader = child.stdout.getReader();
    expect(new TextDecoder().decode((await reader.read()).value)).toContain("ready");
    reader.releaseLock();
    return child;
  }

  /** The sandbox's label value, read from the container it runs commands in. */
  async function labelOf(current: DockerSandbox): Promise<string> {
    const { stdout } = await run(await current.spawn("cat", { args: ["/etc/hostname"] }));
    return (await engine<{ Config: { Labels: Record<string, string> } }>(`/containers/${stdout}/json`)).json().Config.Labels[LABEL]!;
  }

  function filter(label: string): string {
    return encodeURIComponent(JSON.stringify({ label: [label] }));
  }

  async function containers(label: string) {
    return (await engine<{ Id: string; Command: string }[]>(`/containers/json?all=true&filters=${filter(`${LABEL}=${label}`)}`)).json();
  }

  async function networks(label: string) {
    return (await engine<{ IPAM: { Config: { Gateway?: string }[] } }[]>(`/networks?filters=${filter(`${LABEL}=${label}`)}`)).json();
  }

  it("creates one container, one proxy sidecar and one network for concurrent starts, and close() removes them", async () => {
    sandbox = new DockerSandbox({ root: directory, allowedDomains: ["example.com"] });
    await Promise.all([sandbox.start(), sandbox.start()]);
    const label = await labelOf(sandbox);
    const created = await containers(label);
    expect(created).toHaveLength(2);
    // A crashing proxy prints its source; the marker it waits for must not be in it.
    for (const { Command } of created) expect(Command).not.toContain(PROXY_READY);
    expect(await networks(label)).toHaveLength(1);
    await sandbox.close();
    expect(await containers(label)).toHaveLength(0);
    expect(await networks(label)).toHaveLength(0);
  }, CASE_TIMEOUT_MS);

  it("refuses to run once a hidden path is replaced on the host", async () => {
    await writeFile(join(directory, ".env"), "TOKEN=old");
    await mkdir(join(directory, "secret"));
    await writeFile(join(directory, "secret", "key"), "old key");
    sandbox = new DockerSandbox({ root: directory, denyRead: ["secret"] });
    expect((await run(await sandbox.spawn("cat", { args: [".env"] }))).stdout).toBe("");
    // Replacing a mountpoint on the host detaches the mask from it.
    await writeFile(join(directory, ".env.tmp"), "TOKEN=new-secret");
    await rename(join(directory, ".env.tmp"), join(directory, ".env"));
    await expect(sandbox.spawn("cat", { args: [".env"] })).rejects.toMatchObject({ code: "SandboxRestartRequired" });
    await rm(join(directory, ".env"));
    await rm(join(directory, "secret"), { recursive: true });
    await mkdir(join(directory, "secret"));
    await expect(sandbox.spawn("cat", { args: ["secret/key"] })).rejects.toMatchObject({ code: "SandboxRestartRequired" });
  }, CASE_TIMEOUT_MS);

  it("kill() returns even when the command deletes everything in /tmp", async () => {
    sandbox = new DockerSandbox({ root: directory });
    const child = await started(sandbox, "find /tmp -mindepth 1 -delete; echo ready; sleep 300");
    const killing = Date.now();
    await child.kill();
    expect(Date.now() - killing).toBeLessThan(KILL_DEADLINE_MS);
    expect(await child.exited).toEqual({ exitCode: SIGKILL_EXIT, signal: null });
  }, CASE_TIMEOUT_MS);

  it("kill() also stops processes that started their own session", async () => {
    sandbox = new DockerSandbox({ root: directory });
    const child = await started(sandbox, "setsid sleep 301 & echo ready; sleep 302");
    const killing = Date.now();
    await child.kill();
    expect(Date.now() - killing).toBeLessThan(KILL_DEADLINE_MS);
    const left = await run(await sandbox.spawn("sh", { args: ["-c", "for f in /proc/[0-9]*/cmdline; do tr '\\0' ' ' < \"$f\"; echo; done 2>/dev/null | grep -c '^sleep 30' || true"] }));
    expect(left.stdout).toBe("0");
  }, CASE_TIMEOUT_MS);

  it("kill() stops processes in the group that dropped the environment", async () => {
    sandbox = new DockerSandbox({ root: directory });
    const main = await sandbox.spawn("env", { args: ["-i", "sleep", "303"] });
    const parent = await started(sandbox, "env -i sleep 304 & echo ready; sleep 305");
    for (const child of [main, parent]) {
      const killing = Date.now();
      await child.kill();
      expect(Date.now() - killing).toBeLessThan(KILL_DEADLINE_MS);
      expect(await child.exited).toEqual({ exitCode: SIGKILL_EXIT, signal: null });
    }
    const left = await run(await sandbox.spawn("sh", { args: ["-c", "for f in /proc/[0-9]*/cmdline; do tr '\\0' ' ' < \"$f\"; echo; done 2>/dev/null | grep -c '^sleep 30' || true"] }));
    expect(left.stdout).toBe("0");
  }, CASE_TIMEOUT_MS);

  it("gives commands a writable HOME that env can override", async () => {
    sandbox = new DockerSandbox({ root: directory });
    expect((await run(await sandbox.spawn("sh", { args: ["-c", 'touch "$HOME/x" && echo "$HOME"'] }))).exitCode).toBe(0);
    expect((await run(await sandbox.spawn("sh", { args: ["-c", 'echo "$HOME"'], env: { HOME: OTHER_HOME } }))).stdout).toBe(OTHER_HOME);
  }, CASE_TIMEOUT_MS);

  it("has Python, Node.js and git, installs tools without network, and applies setup and env", async () => {
    sandbox = new DockerSandbox({ root: directory, setup: "echo prepared > /etc/setup-ran", env: { LEVEL: "all" } });
    const script = `set -e; git --version > /dev/null; cc --version > /dev/null; python --version | cut -d' ' -f1; cat /etc/setup-ran; echo $LEVEL
mkdir tool; cd tool; echo '{"name":"tool","version":"1.0.0","bin":"tool.js"}' > package.json; printf '#!/usr/bin/env node\\nconsole.log("installed")' > tool.js; npm install -g . > /dev/null; tool`;
    expect((await run(await sandbox.spawn("sh", { args: ["-c", script] }))).stdout.trim()).toBe("Python\nprepared\nall\ninstalled");
  }, CASE_TIMEOUT_MS);

  it("rejects a cwd that is a file, resolved in the container", async () => {
    await writeFile(join(directory, "file"), "");
    sandbox = new DockerSandbox({ root: directory });
    await expect(sandbox.spawn("true", { cwd: "file" })).rejects.toMatchObject({ code: "InvalidConfiguration", message: expect.stringContaining("file") });
  }, CASE_TIMEOUT_MS);

  // Windows cannot deny a directory with chmod, and commands run as root there.
  it.skipIf(process.platform === "win32")("rejects a cwd under a directory commands cannot enter with InvalidConfiguration", async () => {
    await mkdir(join(directory, "locked", "sub"), { recursive: true });
    await chmod(join(directory, "locked"), NO_PERMISSIONS);
    try {
      sandbox = new DockerSandbox({ root: directory });
      await expect(sandbox.spawn("true", { cwd: "locked/sub" })).rejects.toMatchObject({ code: "InvalidConfiguration", message: expect.stringContaining("locked/sub") });
    } finally {
      await chmod(join(directory, "locked"), OWNER_PERMISSIONS);
    }
  }, CASE_TIMEOUT_MS);

  it("starts its container again once Docker stopped it", async () => {
    sandbox = new DockerSandbox({ root: directory });
    const { stdout: id } = await run(await sandbox.spawn("cat", { args: ["/etc/hostname"] }));
    expect((await engine(`/containers/${id}/stop?t=0`, { method: "POST" })).status).toBeLessThan(BAD_REQUEST);
    expect(await run(await sandbox.spawn("sh", { args: ["-c", "echo back"] }))).toEqual({ stdout: "back", exitCode: 0 });
  }, CASE_TIMEOUT_MS);

  it("reports processes ended by close() as killed", async () => {
    sandbox = new DockerSandbox({ root: directory });
    const child = await started(sandbox, "echo ready; sleep 300");
    await sandbox.close();
    expect(await child.exited).toEqual({ exitCode: SIGKILL_EXIT, signal: null });
  }, CASE_TIMEOUT_MS);

  it("reaches allowed domains only through the proxy", async () => {
    // The allowed host is the proxy itself, so no server has to be reachable from the engine's network.
    sandbox = new DockerSandbox({ root: directory, allowedDomains: ["localhost"] });
    const script = `const proxy = new URL(process.env.HTTP_PROXY);
const viaProxy = (url) => new Promise((done) => require("node:http").get({ host: proxy.hostname, port: proxy.port, path: url }, (reply) => done(reply.statusCode)).on("error", (error) => done(error.code)));
const direct = (url) => fetch(url, { signal: AbortSignal.timeout(${PROBE_TIMEOUT_MS}) }).then((reply) => reply.status, (error) => error.cause?.code ?? error.name);
Promise.all([viaProxy(\`http://localhost:\${proxy.port}/\`), viaProxy("http://example.org/"), direct("http://example.org/")]).then((results) => console.log(results.join(" ")));`;
    const [allowed, refused, direct] = (await run(await sandbox.spawn("node", { args: ["-e", script], env: { NODE_USE_ENV_PROXY: "0" } }))).stdout.split(" ");
    // The proxy forwarded the allowed request to itself, which rejects a request without an absolute URL.
    expect(allowed).toBe(String(BAD_REQUEST));
    expect(refused).toBe(String(FORBIDDEN));
    expect(Number(direct)).toBeNaN();
  }, CASE_TIMEOUT_MS);

  it("cannot reach the engine's host with allowed domains", async () => {
    // One server on this machine and one in the engine host's network namespace (the VM under Docker Desktop).
    let requests = 0;
    const server: Server = createServer((_request, response) => {
      requests++;
      response.end(HOST_REPLY);
    });
    await new Promise<void>((done) => server.listen(0, "0.0.0.0", done));
    const helper = await engine<{ Id: string }>("/containers/create", {
      method: "POST",
      body: {
        Image: IMAGE, Labels: { [TEST_LABEL]: "host-probe" }, Cmd: [],
        Entrypoint: ["node", "-e", `const server = require("node:http").createServer((q, r) => r.end(${JSON.stringify(HOST_REPLY)})).listen(0, "0.0.0.0", () => console.log(${JSON.stringify(LISTENING)} + server.address().port))`],
        HostConfig: { NetworkMode: "host" },
      },
    });
    const helperId = helper.json().Id;
    try {
      await engine(`/containers/${helperId}/start`, { method: "POST" });
      let enginePort = "";
      for (let tries = 0; !enginePort && tries < 100; tries++) {
        enginePort = /listening on (\d+)/.exec((await engine(`/containers/${helperId}/logs?stdout=true`)).text)?.[1] ?? "";
        if (!enginePort) await new Promise((done) => setTimeout(done, 100));
      }
      expect(enginePort).not.toBe("");
      sandbox = new DockerSandbox({ root: directory, allowedDomains: ["example.com"] });
      const label = await labelOf(sandbox);
      const bridge = (await engine<{ IPAM: { Config: { Gateway?: string }[] } }>("/networks/bridge")).json();
      const gateways = [...(await networks(label)), bridge].flatMap(({ IPAM }) => IPAM.Config.map(({ Gateway }) => Gateway)).filter((address) => address !== undefined);
      const external = Object.values(networkInterfaces()).flat().filter((address) => address?.family === "IPv4" && !address.internal).map((address) => address!.address);
      const { port } = server.address() as { port: number };
      const urls = ["127.0.0.1", ...gateways, ...external].flatMap((host) => [`http://${host}:${enginePort}/`, `http://${host}:${port}/`]);
      const probe = `Promise.all(process.argv.slice(1).map((url) => fetch(url, { signal: AbortSignal.timeout(${PROBE_TIMEOUT_MS}) }).then((reply) => reply.text(), (error) => error.cause?.code ?? error.name))).then((results) => console.log(results.join(" ")))`;
      const { stdout } = await run(await sandbox.spawn("node", { args: ["-e", probe, ...urls], env: { NODE_USE_ENV_PROXY: "0" } }));
      expect(stdout).not.toContain(HOST_REPLY);
      expect(requests).toBe(0);
    } finally {
      await engine(`/containers/${helperId}?force=true`, { method: "DELETE" });
      server.closeAllConnections();
      await new Promise<void>((done) => server.close(() => done()));
    }
  }, CASE_TIMEOUT_MS);
});
