import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { DockerSandbox, type DockerSandboxOptions } from "../src/index.js";

const UNAVAILABLE_DEADLINE_MS = 5_000;
let root: string;
let sandbox: DockerSandbox | undefined;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "tessar-docker-sandbox-"));
});

afterEach(async () => {
  await sandbox?.close();
  sandbox = undefined;
  await rm(root, { recursive: true, force: true });
});

/** A socket path or named pipe where nothing listens. */
function nowhere(): string {
  return process.platform === "win32" ? `//./pipe/tessar-nowhere-${randomUUID()}` : join(tmpdir(), `tessar-nowhere-${randomUUID()}.sock`);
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
  expect("files" in sandbox).toBe(false);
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
  await new Promise<void>((done) => engine.listen(socketPath, done));
  try {
    sandbox = new DockerSandbox({ root, socketPath });
    await expect(sandbox.start()).rejects.toMatchObject({ code: "SandboxUnavailable", message: expect.stringContaining("Docker") });
  } finally {
    engine.closeAllConnections();
    await new Promise<void>((done) => engine.close(() => done()));
  }
});

it("refuses to spawn after close", async () => {
  sandbox = new DockerSandbox({ root, socketPath: nowhere() });
  await sandbox.close();
  await expect(sandbox.spawn("true")).rejects.toMatchObject({ code: "SandboxClosed" });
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
