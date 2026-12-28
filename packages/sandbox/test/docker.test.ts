import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { once } from "node:events";
import { createServer, type Server } from "node:http";
import type { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { DockerSandbox, type DockerSandboxOptions } from "../src/index.js";

const UNAVAILABLE_DEADLINE_MS = 5_000;
// kill() tries 3 times, waiting up to 4 seconds each and pausing 500 ms between attempts.
const KILL_CASE_TIMEOUT_MS = 30_000;
const KILL_ATTEMPTS = 3;
const KILL_PAUSE_MS = 500;
// Timers may fire a millisecond or so before the requested delay, as measured by Date.now().
const TIMER_SLACK_MS = 20;
const SIGKILL_EXIT = 137;
const NOT_FOUND = 404;
const SERVER_ERROR = 500;
// A kill() whose container is gone resolves at once, well inside one KILL_TIMEOUT_MS (4 s).
const GONE_DEADLINE_MS = 2_000;
// Answers an exec attach; the output then ends at once.
const UPGRADED = "HTTP/1.1 101 UPGRADED\r\nConnection: Upgrade\r\nUpgrade: tcp\r\n\r\n";
const ATTACH = /\/attach\?/;
/** Accepts the connections that hold a container's input open, and closes them with the engine's others. */
function acceptAttach(engine: Server): void {
  const attached: Socket[] = [];
  engine.on("upgrade", (incoming, socket: Socket) => {
    if (!ATTACH.test(incoming.url ?? "")) return;
    attached.push(socket);
    socket.on("error", () => undefined).resume().write(UPGRADED);
  });
  const closeOthers = engine.closeAllConnections.bind(engine);
  engine.closeAllConnections = () => {
    closeOthers();
    for (const socket of attached) socket.destroy();
  };
}
let root: string;
let sandbox: DockerSandbox | undefined;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "beavory-docker-sandbox-"));
});

afterEach(async () => {
  await sandbox?.close();
  sandbox = undefined;
  await rm(root, { recursive: true, force: true });
});

/** A socket path or named pipe where nothing listens. */
function nowhere(): string {
  return process.platform === "win32" ? `//./pipe/beavory-nowhere-${randomUUID()}` : join(tmpdir(), `beavory-nowhere-${randomUUID()}.sock`);
}

it("requires a root", () => {
  for (const options of [{}, { root: "" }, { root: "  " }, { root: join(root, "missing") }])
    expect(() => new DockerSandbox(options as DockerSandboxOptions)).toThrow(expect.objectContaining({
      code: "InvalidConfiguration",
      message: expect.stringContaining("root"),
    }));
});

it("rejects non-positive resource limits", () => {
  for (const options of [{ memoryBytes: 0 }, { pidsLimit: -1 }, { memoryBytes: 1.5 }])
    expect(() => new DockerSandbox({ root, ...options })).toThrow(expect.objectContaining({ code: "InvalidConfiguration" }));
});

it("describes a local container sandbox", () => {
  sandbox = new DockerSandbox({ root });
  expect(sandbox.isolation).toBe("container");
  expect(sandbox.location).toBe("local");
  expect(sandbox.hostRoot).toBe(realpathSync(root));
  expect(sandbox.root).toBe(process.platform === "win32" ? "/workspace" : realpathSync(root));
  expect(sandbox.files).toBeDefined();
});

it("rejects start() quickly with SandboxUnavailable naming Docker when no engine listens", async () => {
  sandbox = new DockerSandbox({ root, socketPath: nowhere() });
  const started = Date.now();
  await expect(sandbox.start()).rejects.toMatchObject({ code: "SandboxUnavailable", message: expect.stringContaining("Docker") });
  expect(Date.now() - started).toBeLessThan(UNAVAILABLE_DEADLINE_MS);
  await sandbox.close();
});

it("reports an engine reply that is not JSON as SandboxUnavailable", async () => {
  const socketPath = nowhere();
  const engine = createServer((incoming, outgoing) => outgoing.end(incoming.url === "/_ping" ? "OK" : "not json"));
  acceptAttach(engine);
  await new Promise<void>((done) => engine.listen(socketPath, done));
  try {
    sandbox = new DockerSandbox({ root, socketPath });
    await expect(sandbox.start()).rejects.toMatchObject({ code: "SandboxUnavailable", message: expect.stringContaining("Docker") });
  } finally {
    engine.closeAllConnections();
    await new Promise<void>((done) => engine.close(() => done()));
  }
});

it("refuses to spawn after close, even with a bad cwd or program name", async () => {
  sandbox = new DockerSandbox({ root, socketPath: nowhere() });
  await sandbox.close();
  await expect(sandbox.spawn("true")).rejects.toMatchObject({ code: "SandboxClosed" });
  await expect(sandbox.spawn("true", { cwd: ".." })).rejects.toMatchObject({ code: "SandboxClosed" });
  await expect(sandbox.spawn("-l")).rejects.toMatchObject({ code: "SandboxClosed" });
});

it("rejects a program name that starts with - or a cwd that leaves root, before contacting Docker", async () => {
  sandbox = new DockerSandbox({ root, socketPath: nowhere() });
  for (const file of ["-l", "", 5 as never])
    await expect(sandbox.spawn(file)).rejects.toMatchObject({ code: "InvalidConfiguration" });
  for (const cwd of ["..", "/", "../x"])
    await expect(sandbox.spawn("true", { cwd })).rejects.toMatchObject({ code: "InvalidConfiguration", message: expect.stringContaining(cwd) });
});

it("asks for a new sandbox when its stopped container cannot start again", async () => {
  const socketPath = nowhere();
  let starts = 0;
  // Answers just enough of the Engine API to start, then reports the container stopped for good.
  const engine = createServer((incoming, outgoing) => {
    const url = incoming.url ?? "";
    incoming.resume().on("end", () => {
      if (url === "/_ping") return outgoing.end("OK");
      if (url.startsWith("/containers/json") || url.startsWith("/networks")) return outgoing.end("[]");
      if (url === "/containers/create") return outgoing.end(JSON.stringify({ Id: "stopped" }));
      if (url === "/containers/stopped/start" && starts++ === 0) return outgoing.writeHead(204).end();
      if (url === "/containers/stopped/start") return outgoing.writeHead(500).end(JSON.stringify({ message: "cannot start" }));
      if (url === "/containers/stopped/exec") return outgoing.writeHead(409).end(JSON.stringify({ message: "container stopped is not running" }));
      outgoing.end("{}");
    });
  });
  acceptAttach(engine);
  await new Promise<void>((done) => engine.listen(socketPath, done));
  try {
    sandbox = new DockerSandbox({ root, socketPath });
    await expect(sandbox.spawn("true")).rejects.toMatchObject({ code: "SandboxEngineFailed", message: expect.stringContaining("restart the sandbox") });
    expect(starts).toBe(2);
  } finally {
    await sandbox?.close();
    sandbox = undefined;
    engine.closeAllConnections();
    await new Promise<void>((done) => engine.close(() => done()));
  }
});

interface KillBehaviour {
  /** How many execs after the first fail with a server error. Default none. */
  failedKills?: number;
  /** The exit code the kill script reports. Default 0. */
  killExit?: number;
  /** The kill execs' output never ends. */
  hangKills?: boolean;
}

/**
 * Answers just enough of the Engine API to run commands whose output ends at once. `running(execs)` says whether the
 * first exec still runs, given how many execs were created; once `gone` is set, Docker no longer knows the container
 * or its execs. `killSockets` holds the engine's end of each kill exec's connection, `killTimes` when each kill exec was asked for.
 */
async function execEngine(running: (execs: number) => boolean, { failedKills = 0, killExit = 0, hangKills = false }: KillBehaviour = {}) {
  const socketPath = nowhere();
  const state = { execs: 0, gone: false, killSockets: [] as Socket[], killTimes: [] as number[] };
  const engine = createServer((incoming, outgoing) => {
    const url = incoming.url ?? "";
    incoming.resume().on("end", () => {
      if (url === "/_ping") return outgoing.end("OK");
      if (url.startsWith("/containers/json") || url.startsWith("/networks")) return outgoing.end("[]");
      if (url === "/containers/create") return outgoing.end(JSON.stringify({ Id: "running" }));
      if (url === "/containers/running/exec") {
        if (state.gone) return outgoing.writeHead(NOT_FOUND).end(JSON.stringify({ message: "No such container: running" }));
        if (state.execs > 0) state.killTimes.push(Date.now());
        if (state.execs > 0 && state.execs <= failedKills) {
          state.execs++;
          return outgoing.writeHead(SERVER_ERROR).end(JSON.stringify({ message: "engine error" }));
        }
        return outgoing.end(JSON.stringify({ Id: `exec-${state.execs++}` }));
      }
      if (url === "/exec/exec-0/json") {
        if (state.gone) return outgoing.writeHead(NOT_FOUND).end("{}");
        const still = running(state.execs);
        return outgoing.end(JSON.stringify({ Running: still, ExitCode: still ? null : SIGKILL_EXIT }));
      }
      if (/^\/exec\/exec-\d+\/json$/.test(url)) return outgoing.end(JSON.stringify({ Running: false, ExitCode: killExit }));
      outgoing.end("{}");
    });
  });
  engine.on("upgrade", (incoming, socket: Socket) => {
    if (ATTACH.test(incoming.url ?? "")) return;
    if (incoming.url === "/exec/exec-0/start") return socket.end(UPGRADED);
    state.killSockets.push(socket);
    // Like Docker, end the connection once the client ends or drops it.
    socket.on("error", () => undefined).resume().on("end", () => socket.end());
    if (hangKills) socket.write(UPGRADED);
    else socket.end(UPGRADED);
  });
  acceptAttach(engine);
  await new Promise<void>((done) => engine.listen(socketPath, done));
  const stop = async () => {
    state.gone = true;
    for (const socket of state.killSockets) socket.destroy();
    await sandbox?.close();
    sandbox = undefined;
    engine.closeAllConnections();
    await new Promise<void>((done) => engine.close(() => done()));
  };
  return { socketPath, state, stop };
}

it("resolves kill() once Docker reports the command gone", async () => {
  // The command runs until the first kill exec is created.
  const { socketPath, state, stop } = await execEngine((execs) => execs < 2);
  try {
    sandbox = new DockerSandbox({ root, socketPath });
    const child = await sandbox.spawn("sleep", { args: ["300"] });
    await child.kill();
    expect(await child.exited).toEqual({ exitCode: SIGKILL_EXIT, signal: null });
    expect(state.execs).toBe(2);
  } finally {
    await stop();
  }
}, KILL_CASE_TIMEOUT_MS);

it("pauses between kill() attempts, so a short engine hiccup does not use them all", async () => {
  // The first two kill execs fail at once; the third ends the command.
  const { socketPath, state, stop } = await execEngine((execs) => execs <= KILL_ATTEMPTS, { failedKills: KILL_ATTEMPTS - 1 });
  try {
    sandbox = new DockerSandbox({ root, socketPath });
    const child = await sandbox.spawn("sleep", { args: ["300"] });
    await child.kill();
    expect(await child.exited).toEqual({ exitCode: SIGKILL_EXIT, signal: null });
    expect(state.killTimes).toHaveLength(KILL_ATTEMPTS);
    for (let attempt = 1; attempt < KILL_ATTEMPTS; attempt++)
      expect(state.killTimes[attempt]! - state.killTimes[attempt - 1]!).toBeGreaterThanOrEqual(KILL_PAUSE_MS - TIMER_SLACK_MS);
  } finally {
    await stop();
  }
}, KILL_CASE_TIMEOUT_MS);

it("rejects kill() with SandboxEngineFailed when the command outlives every attempt", async () => {
  const { socketPath, state, stop } = await execEngine(() => true);
  try {
    sandbox = new DockerSandbox({ root, socketPath });
    const child = await sandbox.spawn("sleep", { args: ["300"] });
    await expect(child.kill()).rejects.toMatchObject({ code: "SandboxEngineFailed", details: { attempts: KILL_ATTEMPTS } });
    expect(state.execs).toBe(1 + KILL_ATTEMPTS);
  } finally {
    await stop();
  }
}, KILL_CASE_TIMEOUT_MS);

it("rejects kill() when the kill exec keeps failing while the command runs", async () => {
  const { socketPath, state, stop } = await execEngine(() => true, { failedKills: KILL_ATTEMPTS });
  try {
    sandbox = new DockerSandbox({ root, socketPath });
    const child = await sandbox.spawn("sleep", { args: ["300"] });
    await expect(child.kill()).rejects.toMatchObject({ code: "SandboxEngineFailed", details: { attempts: KILL_ATTEMPTS } });
    expect(state.execs).toBe(1 + KILL_ATTEMPTS);
  } finally {
    await stop();
  }
}, KILL_CASE_TIMEOUT_MS);

it("rejects kill() when the kill exec cannot start after the command exited", async () => {
  // Background processes the command left may still run, so an exited command is no proof they are gone.
  const { socketPath, state, stop } = await execEngine(() => false, { failedKills: KILL_ATTEMPTS });
  try {
    sandbox = new DockerSandbox({ root, socketPath });
    const child = await sandbox.spawn("sleep", { args: ["300"] });
    await child.exited;
    await expect(child.kill()).rejects.toMatchObject({ code: "SandboxEngineFailed", details: { attempts: KILL_ATTEMPTS } });
    expect(state.execs).toBe(1 + KILL_ATTEMPTS);
  } finally {
    await stop();
  }
}, KILL_CASE_TIMEOUT_MS);

it("rejects kill() when the kill script reports processes it could not end", async () => {
  // The command itself dies at the first kill, but the script exits 1 each time.
  const { socketPath, state, stop } = await execEngine((execs) => execs < 2, { killExit: 1 });
  try {
    sandbox = new DockerSandbox({ root, socketPath });
    const child = await sandbox.spawn("sleep", { args: ["300"] });
    await expect(child.kill()).rejects.toMatchObject({ code: "SandboxEngineFailed", details: { attempts: KILL_ATTEMPTS } });
    expect(state.execs).toBe(1 + KILL_ATTEMPTS);
  } finally {
    await stop();
  }
}, KILL_CASE_TIMEOUT_MS);

it("closes the connection of a kill attempt that timed out", async () => {
  const { socketPath, state, stop } = await execEngine(() => true, { hangKills: true });
  try {
    sandbox = new DockerSandbox({ root, socketPath });
    const child = await sandbox.spawn("sleep", { args: ["300"] });
    await expect(child.kill()).rejects.toMatchObject({ code: "SandboxEngineFailed" });
    expect(state.killSockets).toHaveLength(KILL_ATTEMPTS);
    await Promise.all(state.killSockets.map((socket) => socket.closed ? undefined : once(socket, "close")));
  } finally {
    await stop();
  }
}, KILL_CASE_TIMEOUT_MS);

it("resolves kill() at once when the container is gone", async () => {
  const { socketPath, state, stop } = await execEngine(() => true);
  try {
    sandbox = new DockerSandbox({ root, socketPath });
    const child = await sandbox.spawn("sleep", { args: ["300"] });
    state.gone = true;
    const killing = Date.now();
    await child.kill();
    expect(Date.now() - killing).toBeLessThan(GONE_DEADLINE_MS);
  } finally {
    await stop();
  }
}, KILL_CASE_TIMEOUT_MS);

it("pins .git and mounts its hooks, config and info read-only", async () => {
  await mkdir(join(root, ".git", "hooks"), { recursive: true });
  await mkdir(join(root, ".git", "info"));
  await writeFile(join(root, ".git", "config"), "");
  const socketPath = nowhere();
  let created: { HostConfig: { Mounts: unknown[] } } | undefined;
  // Answers just enough of the Engine API to create and start the container, keeping its configuration.
  const engine = createServer((incoming, outgoing) => {
    const url = incoming.url ?? "";
    let body = "";
    incoming.setEncoding("utf8").on("data", (chunk: string) => body += chunk).on("end", () => {
      if (url === "/_ping") return outgoing.end("OK");
      if (url.startsWith("/containers/json") || url.startsWith("/networks")) return outgoing.end("[]");
      if (url === "/containers/create") {
        created = JSON.parse(body);
        return outgoing.end(JSON.stringify({ Id: "created" }));
      }
      if (url === "/containers/created/start") return outgoing.writeHead(204).end();
      outgoing.end("{}");
    });
  });
  acceptAttach(engine);
  await new Promise<void>((done) => engine.listen(socketPath, done));
  try {
    sandbox = new DockerSandbox({ root, socketPath });
    await sandbox.start();
    const host = join(realpathSync(root), ".git");
    const target = `${sandbox.root}/.git`;
    expect(created?.HostConfig.Mounts).toEqual(expect.arrayContaining([
      { Type: "bind", Source: host, Target: target },
      ...["hooks", "config", "info"].map((name) => ({ Type: "bind", Source: join(host, name), Target: `${target}/${name}`, ReadOnly: true })),
    ]));
  } finally {
    await sandbox?.close();
    sandbox = undefined;
    engine.closeAllConnections();
    await new Promise<void>((done) => engine.close(() => done()));
  }
});
