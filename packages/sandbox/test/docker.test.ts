import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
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
