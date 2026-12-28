import { mkdtemp, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { AssistantMessage, MessageCodec, tool, ToolDecision, type ToolMessage } from "@beavory/core";
import { MockRuntime } from "../../../packages/core/src/testing/mock-runtime.js";
import type { ToolExecutionContext } from "@beavory/core/tool";
import type { Sandbox, SandboxExit, SandboxProcess, SandboxSpawnOptions } from "@beavory/sandbox";
import { afterEach, beforeEach, expect, it } from "vitest";
import { createExecCommand, BeavoryWorkspaceError, WorkspacePlugin } from "../src/index.js";

const temporaryRoot = resolve(tmpdir());
const message = (completion: unknown) => (completion as { message: ToolMessage }).message;
const context = { signal: AbortSignal.any([]), progress: () => { } } as unknown as ToolExecutionContext;
const node = `"${process.execPath}"`;
const input = { command: `${node} command.mjs`, reason: "Run the project fixture" };
const LEFTOVER_LIFETIME_MS = 8_000;
const RETURN_DEADLINE_MS = 4_000;
const SLOW_CONSUMER_MS = 2;
let root: string;

beforeEach(async () => {
  root = await mkdtemp(join(temporaryRoot, "beavory-workspace-exec-"));
});

afterEach(async () => {
  expect(resolve(root, "..")).toBe(temporaryRoot);
  await rm(root, { recursive: true, force: true });
});

it("runs from the project root and returns stdout, stderr and a nonzero exit code", async () => {
  await writeFile(join(root, "command.mjs"), `
    process.stdout.write(process.cwd());
    process.stderr.write("failed");
    process.exitCode = 7;
  `);
  const result = await createExecCommand({ root }).execute(input, context);
  const { stdout } = (message(result).content[0] as unknown as { data: { stdout: string } }).data;
  // Windows may report the directory by its 8.3 short name (RUNNER~1); compare canonical paths.
  expect(await realpath(stdout)).toBe(await realpath(root));
  expect(message(result).content).toEqual([
    { type: "data", data: { stdout, stderr: "failed", exitCode: 7, truncated: false } },
  ]);
});

it("passes quoted arguments and pipelines through the platform shell", async () => {
  await writeFile(join(root, "command.mjs"), "process.stdout.write(process.argv[2]);");
  await writeFile(join(root, "consume.mjs"), "process.stdin.pipe(process.stdout);");
  const command = `${node} command.mjs "quoted argument" | ${node} consume.mjs`;
  const result = await createExecCommand({ root }).execute({ ...input, command }, context);
  expect(message(result).content).toEqual([
    { type: "data", data: { stdout: "quoted argument", stderr: "", exitCode: 0, truncated: false } },
  ]);
});

it("drains large output and keeps the tail of a line that exceeds the byte budget", async () => {
  await writeFile(join(root, "command.mjs"), 'process.stdout.write("0123456789".repeat(20_000));');
  const exec = createExecCommand({ root, maxOutputBytes: 5 });
  const result = await exec.execute(input, context);
  expect(message(result).content).toEqual([
    { type: "data", data: { stdout: "56789", stderr: "", exitCode: 0, truncated: true } },
  ]);
});

it("keeps the last complete lines when the shared byte budget cuts an older line", async () => {
  await writeFile(join(root, "command.mjs"), `
    process.stdout.write("old line\\nready\\n");
    setTimeout(() => process.stderr.write("fatal\\n"), 100);
  `);
  const result = await createExecCommand({ root, maxOutputBytes: 14 }).execute(input, context);
  expect(message(result).content).toEqual([
    { type: "data", data: { stdout: "ready\n", stderr: "fatal\n", exitCode: 0, truncated: true } },
  ]);
});

it("keeps the tail of a cut stream that has no newline while the other stream has complete lines", async () => {
  await writeFile(join(root, "command.mjs"), `
    process.stdout.write("0123456789".repeat(100));
    setTimeout(() => process.stderr.write("fatal\\n"), 100);
  `);
  const result = await createExecCommand({ root, maxOutputBytes: 14 }).execute(input, context);
  expect(message(result).content).toEqual([
    { type: "data", data: { stdout: "23456789", stderr: "fatal\n", exitCode: 0, truncated: true } },
  ]);
});

it("retains at most 2,000 lines even below the byte limit", async () => {
  await writeFile(join(root, "command.mjs"), 'process.stdout.write("old\\n" + "x\\n".repeat(1_999) + "last");');
  const result = await createExecCommand({ root }).execute(input, context);
  expect(message(result).content).toEqual([
    { type: "data", data: { stdout: "x\n".repeat(1_999) + "last", stderr: "", exitCode: 0, truncated: true } },
  ]);
});

it("keeps at most 50 KiB of output by default", async () => {
  await writeFile(join(root, "command.mjs"), 'process.stdout.write("x".repeat(60 * 1024));');
  const result = await createExecCommand({ root }).execute(input, context);
  expect(message(result).content).toEqual([
    { type: "data", data: { stdout: "x".repeat(50 * 1024), stderr: "", exitCode: 0, truncated: true } },
  ]);
});

it("stops a command at the timeout and returns what it printed", async () => {
  await writeFile(join(root, "command.mjs"), 'console.log("installing"); process.stderr.write("slow"); setTimeout(() => console.log("late"), 20_000);');
  const stopped = async (exec: ReturnType<typeof createExecCommand>, timeoutSeconds?: number) =>
    message(await exec.execute({ ...input, timeoutSeconds }, context)).content;
  const result = (seconds: number, most: number) => [{
    type: "data", data: { stdout: "installing\n", stderr: `slow\n[Stopped after ${seconds} seconds. timeoutSeconds allows up to ${most}.]`, exitCode: 124, truncated: false },
  }];
  // The model's own limit wins over the default, and never passes the developer's.
  expect(await Promise.all([
    stopped(createExecCommand({ root, timeoutMs: 1_500 })),
    stopped(createExecCommand({ root }), 2),
    stopped(createExecCommand({ root, timeoutMs: 1_000, maxTimeoutMs: 1_500 }), 60),
  ])).toEqual([result(1.5, 600), result(2, 600), result(1.5, 1.5)]);
});

it("lets a command run past the default when the model asks for more time", async () => {
  await writeFile(join(root, "command.mjs"), 'setTimeout(() => console.log("done"), 1_500);');
  const result = await createExecCommand({ root, timeoutMs: 500 }).execute({ ...input, timeoutSeconds: 30 }, context);
  expect(message(result).content).toEqual([{ type: "data", data: { stdout: "done\n", stderr: "", exitCode: 0, truncated: false } }]);
});

it("offers the model a limit it may use, and says which shell and system commands meet", () => {
  const exec = createExecCommand({ root, maxTimeoutMs: 180_000 });
  expect([1, 180, 181, 0, 1.5].map((timeoutSeconds) => exec.inputSchema.safeParse({ ...input, timeoutSeconds }).success)).toEqual([true, true, false, false, false]);
  const system = { win32: "cmd.exe on Windows", darwin: "/bin/sh on macOS", linux: "/bin/sh on Linux" }[process.platform as "linux"];
  expect(exec.description).toContain(`Commands run with ${system}.`);
  const described = (isolation: Sandbox["isolation"]) => createExecCommand({ sandbox: { isolation, spawn() { } } as unknown as Sandbox }).description;
  expect(described("container")).toContain("/bin/sh in a Linux container.");
  expect(described("process")).toContain(`/bin/sh on ${system!.split(" on ")[1]}.`);
  expect(createExecCommand({ root, shell: "bash" }).description).toContain("Commands run with bash on ");
});

it("stops the running command and its child when aborted", async () => {
  await writeFile(join(root, "child.mjs"), `
    import { writeFileSync } from "node:fs";
    writeFileSync("ready", "");
    setTimeout(() => writeFileSync("late", ""), 900);
  `);
  await writeFile(join(root, "command.mjs"), `
    import { spawn } from "node:child_process";
    spawn(process.execPath, ["child.mjs"], { stdio: "inherit" });
  `);
  const stop = new AbortController();
  const reason = new Error("Stop command");
  const result = createExecCommand({ root }).execute(input, { ...context, signal: stop.signal });
  const aborted = expect(result).rejects.toBe(reason);
  try {
    await expect.poll(() => stat(join(root, "ready")).then(() => true, () => false)).toBe(true);
  } finally {
    stop.abort(reason);
  }
  await aborted;
  await delay(900);
  await expect(stat(join(root, "late"))).rejects.toHaveProperty("code", "ENOENT");
});

it("passes only basic host variables and the configured env to the command", async () => {
  process.env.BEAVORY_TEST_SECRET = "leaked";
  try {
    await writeFile(join(root, "command.mjs"),
      "process.stdout.write(JSON.stringify([process.env.BEAVORY_TEST_SECRET ?? null, process.env.EXTRA, !!process.env.PATH]));");
    const result = await createExecCommand({ root, env: { EXTRA: "given" } }).execute(input, context);
    expect(message(result).content).toEqual([
      { type: "data", data: { stdout: '[null,"given",true]', stderr: "", exitCode: 0, truncated: false } },
    ]);
  } finally {
    delete process.env.BEAVORY_TEST_SECRET;
  }
});

it("rejects an invalid command or timeout configuration", async () => {
  for (const options of [{ timeoutMs: 0 }, { maxTimeoutMs: 1_000 }, { maxTimeoutMs: 1.5 }, { timeoutMs: 5, maxTimeoutMs: 2 ** 31 }])
    expect(() => createExecCommand({ root, ...options })).toThrow(BeavoryWorkspaceError);
  expect(() => createExecCommand({ root, env: { BAD: 1 as unknown as string } })).toThrow(BeavoryWorkspaceError);
  const exec = createExecCommand({ root });
  expect(exec.inputSchema.safeParse({ command: input.command }).success).toBe(false);
  await expect(exec.execute({ ...input, command: "  " }, context))
    .rejects.toHaveProperty("code", "InvalidCommand");
  await expect(exec.execute({ ...input, reason: "  " }, context))
    .rejects.toHaveProperty("code", "InvalidCommand");
});

it("exposes the model's reason to the policy hook before execution", async () => {
  await writeFile(join(root, "command.mjs"), 'import { writeFileSync } from "node:fs"; writeFileSync("ran", "");');
  const harness = await MockRuntime.create({
    plugins: [new WorkspacePlugin({ root, tools: { exec_command: true } }), {
      id: "command-policy",
      setup(beavory) {
        beavory.hook(tool.before, ({ payload }) => {
          expect(payload.arguments).toEqual(input);
          return ToolDecision.deny("Command declined");
        });
      },
    }],
    modelScripts: [{
      response: {
        message: MessageCodec.encode(new AssistantMessage([
          { type: "tool-call", toolCallId: "run", toolName: "exec_command", arguments: input },
        ]))
      }
    }, { text: "done" }],
  });
  try {
    const result = await harness.agent.generate("Run the project fixture");
    expect(result.messages.find(({ role }) => role === "tool")?.content)
      .toEqual([{ type: "text", text: "Command declined" }]);
    await expect(stat(join(root, "ran"))).rejects.toHaveProperty("code", "ENOENT");
  } finally {
    await harness.dispose();
  }
});

it.skipIf(process.platform === "win32")("stops background processes the command started when it exits", async () => {
  const result = await createExecCommand({ root }).execute(
    { command: "sleep 30 >/dev/null 2>&1 & echo $!", reason: "Start a background process" },
    context,
  );
  const pid = Number((message(result).content[0] as unknown as { data: { stdout: string } }).data.stdout.trim());
  expect(pid).toBeGreaterThan(0);
  const alive = () => { try { process.kill(pid, 0); return true; } catch { return false; } };
  for (let attempt = 0; attempt < 50 && alive(); attempt++) await delay(20);
  expect(alive()).toBe(false);
});

it("reports stdout and stderr as tool.progress events while the command runs and returns the same result", async () => {
  await writeFile(join(root, "command.mjs"), 'process.stdout.write("out"); process.stderr.write("err");');
  const progress: unknown[] = [];
  const harness = await MockRuntime.create({
    plugins: [new WorkspacePlugin({ root }), {
      id: "progress",
      setup(beavory) {
        beavory.hook(tool.progress, ({ payload }) => void progress.push(payload.progress));
      },
    }],
    modelScripts: [{
      response: {
        message: MessageCodec.encode(new AssistantMessage([
          { type: "tool-call", toolCallId: "run", toolName: "exec_command", arguments: input },
        ]))
      }
    }, { text: "done" }],
  });
  try {
    const result = await harness.agent.generate("Run the project fixture");
    expect(result.messages.find(({ role }) => role === "tool")?.content).toEqual([
      { type: "data", data: { stdout: "out", stderr: "err", exitCode: 0, truncated: false } },
    ]);
    expect(progress).toHaveLength(2);
    expect(progress).toEqual(expect.arrayContaining([{ stream: "stdout", text: "out" }, { stream: "stderr", text: "err" }]));
  } finally {
    await harness.dispose();
  }
});

it("returns output that holds U+0000 with U+FFFD in its place instead of failing the tool", async () => {
  await writeFile(join(root, "command.mjs"), 'process.stdout.write("a.ts\\0b.ts\\0"); process.stderr.write("\\0err");');
  const progress: unknown[] = [];
  const harness = await MockRuntime.create({
    plugins: [new WorkspacePlugin({ root }), {
      id: "progress",
      setup(beavory) {
        beavory.hook(tool.progress, ({ payload }) => void progress.push(payload.progress));
      },
    }],
    modelScripts: [{
      response: {
        message: MessageCodec.encode(new AssistantMessage([
          { type: "tool-call", toolCallId: "run", toolName: "exec_command", arguments: input },
        ]))
      }
    }, { text: "done" }],
  });
  try {
    const result = await harness.agent.generate("Run the project fixture");
    expect(result.messages.find(({ role }) => role === "tool")?.content).toEqual([
      { type: "data", data: { stdout: "a.ts\uFFFDb.ts\uFFFD", stderr: "\uFFFDerr", exitCode: 0, truncated: false } },
    ]);
    expect(progress).toEqual(expect.arrayContaining([
      { stream: "stdout", text: "a.ts\uFFFDb.ts\uFFFD" }, { stream: "stderr", text: "\uFFFDerr" },
    ]));
  } finally {
    await harness.dispose();
  }
});

type Progress = { stream: string; text: string };
async function runWithProgress(script: Parameters<typeof fakeSandbox>[0], options: { maxOutputBytes?: number } = {}) {
  const { sandbox } = fakeSandbox(script);
  const exec = createExecCommand({ sandbox, ...options });
  const progress: Progress[] = [];
  const result = await exec.execute({ command: "greet", reason: "Greet" }, { ...context, progress: (value) => progress.push(exec.checkProgress(value) as Progress) });
  return { progress, data: (message(result).content[0] as unknown as { data: { stdout: string; truncated: boolean } }).data };
}
const encoded = (text: string) => new TextEncoder().encode(text);

it("keeps a character split between reads whole and gathers small reads into few events", async () => {
  const { progress, data } = await runWithProgress(({ stdout, exit }) => {
    for (const byte of encoded("héllo wörld")) stdout.enqueue(Uint8Array.of(byte));
    setTimeout(() => exit(0), 10);
  });
  expect(data.stdout).toBe("héllo wörld");
  expect(progress).toEqual([{ stream: "stdout", text: "héllo wörld" }]);
});

it("reports at most maxOutputBytes of progress per call and marks the result truncated", async () => {
  const { progress, data } = await runWithProgress(({ stdout, exit }) => {
    stdout.enqueue(encoded("0123456789"));
    stdout.enqueue(encoded("abcdefghij"));
    setTimeout(() => exit(0), 10);
  }, { maxOutputBytes: 15 });
  expect(progress.map(({ text }) => text).join("")).toBe("0123456789abcde");
  expect(data).toMatchObject({ stdout: "56789abcdefghij", truncated: true });
});

it("reports the end of an incomplete character at the end of output as the result does", async () => {
  const { progress, data } = await runWithProgress(({ stdout, exit }) => {
    stdout.enqueue(Uint8Array.of(0x61, 0xc3));
    setTimeout(() => exit(0), 10);
  });
  expect(data.stdout).toBe("a\uFFFD");
  expect(progress.map(({ text }) => text).join("")).toBe("a\uFFFD");
});

it("keeps a slow stream consumer attached through 8 MB of output", async () => {
  const command = `${node} -e "process.stdout.write('x'.repeat(8 * 1024 * 1024))"`;
  const harness = await MockRuntime.create({
    plugins: [new WorkspacePlugin({ root })],
    modelScripts: [{
      response: {
        message: MessageCodec.encode(new AssistantMessage([
          { type: "tool-call", toolCallId: "run", toolName: "exec_command", arguments: { command, reason: "Write a lot" } },
        ]))
      }
    }, { text: "done" }],
  });
  const seen: string[] = [];
  let progressBytes = 0;
  try {
    for await (const event of harness.agent.stream("Write a lot")) {
      seen.push(event.type);
      if (event.type === tool.progress) progressBytes += Buffer.byteLength((event.payload.progress as Progress).text);
      if (event.type === "stream.end") expect(event.payload.status).toBe("completed");
      await delay(SLOW_CONSUMER_MS);
    }
  } finally {
    await harness.dispose();
  }
  expect(seen).not.toContain("stream.error");
  expect(seen).toContain(tool.end);
  expect(seen).toContain("stream.end");
  expect(progressBytes).toBe(50 * 1024);
}, 60_000);

it("returns when the command exits even though a process it left in the background holds its output open", async () => {
  // The leftover inherits stdout and stderr, as with `npm start &`; on Windows it starts elsewhere so root can be removed.
  const leftover = `${node} -e "setTimeout(() => {}, ${LEFTOVER_LIFETIME_MS})"`;
  const command = process.platform === "win32" ? `start /b /d "${tmpdir()}" "" ${leftover} & echo started` : `${leftover} & echo started`;
  const started = Date.now();
  const result = await createExecCommand({ root, timeoutMs: LEFTOVER_LIFETIME_MS }).execute({ command, reason: "Start a server" }, context);
  expect(Date.now() - started).toBeLessThan(RETURN_DEADLINE_MS);
  const { data } = message(result).content[0] as unknown as { data: { stdout: string; exitCode: number } };
  expect(data.stdout.trim()).toBe("started");
  expect(data.exitCode).toBe(0);
});

function fakeSandbox(script: (process: { stdout: ReadableStreamDefaultController<Uint8Array>; exit(code: number): void }) => void) {
  const calls: { file: string; options: SandboxSpawnOptions | undefined }[] = [];
  const kills: number[] = [];
  const sandbox: Sandbox = {
    isolation: "container",
    location: "local",
    root: "/workspace",
    hostRoot: root,
    start: async () => { },
    close: async () => { },
    async spawn(file, options) {
      calls.push({ file, options });
      let stdout!: ReadableStreamDefaultController<Uint8Array>;
      let stderr!: ReadableStreamDefaultController<Uint8Array>;
      let exit!: (code: number) => void;
      const exited = new Promise<SandboxExit>((resolve) => {
        exit = (exitCode) => {
          stdout.close();
          stderr.close();
          resolve({ exitCode, signal: null });
        };
      });
      const process: SandboxProcess = {
        stdin: new WritableStream(),
        stdout: new ReadableStream({ start: (controller) => { stdout = controller; } }),
        stderr: new ReadableStream({ start: (controller) => { stderr = controller; } }),
        exited,
        kill: async () => {
          kills.push(calls.length);
          exit(137);
        },
      };
      script({ stdout, exit });
      return process;
    },
  };
  return { sandbox, calls, kills };
}

it("requires exactly one of root or sandbox", () => {
  const { sandbox } = fakeSandbox(() => { });
  expect(() => createExecCommand({ root, sandbox })).toThrow(expect.objectContaining({ code: "InvalidConfiguration" }));
  expect(() => createExecCommand({})).toThrow(expect.objectContaining({ code: "InvalidConfiguration" }));
});

it("runs the command through the sandbox's shell with only the configured env", async () => {
  const { sandbox, calls } = fakeSandbox(({ stdout, exit }) => {
    stdout.enqueue(new TextEncoder().encode("hi\n"));
    setTimeout(() => exit(3), 10);
  });
  const result = await createExecCommand({ sandbox, env: { EXTRA: "given" } })
    .execute({ command: "echo hi", reason: "Greet" }, context);
  expect(calls).toEqual([{ file: "/bin/sh", options: { args: ["-c", "echo hi"], env: { EXTRA: "given" } } }]);
  expect(message(result).content).toEqual([
    { type: "data", data: { stdout: "hi\n", stderr: "", exitCode: 3, truncated: false } },
  ]);
});

it("kills the sandbox process when the command times out", async () => {
  const { sandbox, kills } = fakeSandbox(() => { });
  const result = await createExecCommand({ sandbox, timeoutMs: 50 }).execute({ command: "sleep 9", reason: "Wait" }, context);
  expect(message(result).content).toMatchObject([{ type: "data", data: { exitCode: 124 } }]);
  expect(kills).toEqual([1]);
});
