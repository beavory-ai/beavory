import { mkdtemp, rm } from "node:fs/promises";
import { request } from "node:http";
import { homedir } from "node:os";
import { join } from "node:path";
import { defineTool } from "@beavory/core";
import type { ToolExecutionContext } from "@beavory/core/tool";
import { DockerSandbox } from "@beavory/sandbox";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { createRunCode } from "../src/index.js";

const SOCKET = process.platform === "win32" ? "//./pipe/docker_engine" : "/var/run/docker.sock";
const PING_TIMEOUT_MS = 2_000;
const CASE_TIMEOUT_MS = 180_000;
const LINUX = "linux";

// DockerSandbox runs Linux images; a Windows-containers engine (as on GitHub's Windows runners) cannot pull them.
const REACHABLE = await new Promise<boolean>((done) => {
  request({ socketPath: SOCKET, path: "/version", signal: AbortSignal.timeout(PING_TIMEOUT_MS) }, (reply) => {
    let text = "";
    reply.setEncoding("utf8").on("data", (chunk: string) => text += chunk).on("end", () => {
      try { done((JSON.parse(text) as { Os?: string }).Os === LINUX); } catch { done(false); }
    });
  }).on("error", () => done(false)).end();
});

const context = { signal: AbortSignal.any([]), toolExecutionId: "exec", progress: () => { } } as unknown as ToolExecutionContext;
function data(result: object): unknown {
  return ((result as { message: { content: unknown[] } }).message.content[0] as { data: unknown }).data;
}

const double = defineTool({ name: "double", description: "Double", inputSchema: z.object({ n: z.number() }), execute: ({ n }) => n * 2 });

describe.runIf(REACHABLE)("Code Mode in DockerSandbox", () => {
  it("runs scripts in the container and recovers from a child that exhausts its heap", async () => {
    const root = await mkdtemp(join(homedir(), ".beavory-code-mode-test-"));
    const sandbox = new DockerSandbox({ root });
    const spawn = vi.spyOn(sandbox, "spawn");
    try {
      const runCode = createRunCode({ tools: { math: [double] }, sandbox });
      const sum = await runCode.execute({ code: "return 1 + 1;" }, context);
      expect(data(sum)).toEqual({ result: 2, logs: [] });
      const crashed = runCode.execute({ code: "const a = []; while (true) a.push(new Array(1e6).fill(1));" }, context);
      await expect(crashed).rejects.toMatchObject({ code: "CodeExecutorExited" });
      const result = await runCode.execute({ code: "return await math.double({ n: 1 });" }, context);
      expect(data(result)).toEqual({ result: 2, logs: [] });
      expect(spawn).toHaveBeenCalledTimes(3);
    } finally {
      await sandbox.close();
      await rm(root, { recursive: true, force: true });
    }
  }, CASE_TIMEOUT_MS);
});
