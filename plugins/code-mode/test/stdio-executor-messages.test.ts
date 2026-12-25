import type { SandboxExit, SandboxProcess } from "@beavory/sandbox";
import { describe, expect, it, vi } from "vitest";
import { StdioExecutor } from "../src/stdio-executor.js";

const encoder = new TextEncoder();

/** A process whose stdout the test writes and whose stdin the test reads. */
function fakeProcess() {
  let stdout!: ReadableStreamDefaultController<Uint8Array>;
  let exit!: (exit: SandboxExit) => void;
  const written: string[] = [];
  const exited = new Promise<SandboxExit>((resolve) => exit = resolve);
  const process: SandboxProcess = {
    stdin: new WritableStream({ write: (chunk) => void written.push(new TextDecoder().decode(chunk)) }),
    stdout: new ReadableStream({ start: (controller) => void (stdout = controller) }),
    stderr: new ReadableStream({ start: (controller) => controller.close() }),
    exited,
    kill: vi.fn(async () => exit({ exitCode: 137, signal: null })),
  };
  return {
    process, written, exit,
    send: (bytes: Uint8Array | string) => stdout.enqueue(typeof bytes === "string" ? encoder.encode(bytes) : bytes),
    fail: (error: Error) => stdout.error(error),
  };
}

function start(fns = {}, limits: ConstructorParameters<typeof StdioExecutor>[1] = {}) {
  const fake = fakeProcess();
  const launch = vi.fn(async (_args: string[]) => fake.process);
  const result = new StdioExecutor(launch, limits).execute("return 1;", fns, AbortSignal.any([]));
  return { ...fake, launch, result };
}

describe("StdioExecutor messages", () => {
  it.each([
    ["a line that is not JSON", "hello\n"],
    ["null", "null\n"],
    ["a string", '"done"\n'],
    ["an unknown type", '{"type":"other"}\n'],
    ["a call without an id", '{"type":"call","name":"f","input":{}}\n'],
    ["a done without logs", '{"type":"done","result":1}\n'],
    ["a done with a malformed error", '{"type":"done","error":"bad","logs":[]}\n'],
    ["a log without text", '{"type":"log","text":1}\n'],
  ])("ends the run on %s from the child and kills it", async (_label, line) => {
    const { result, send, process } = start();
    send(line);
    await expect(result).rejects.toMatchObject({ code: "CodeExecutorInvalidMessage" });
    expect(process.kill).toHaveBeenCalled();
  });

  it("launches node with the restricting flags, says hello and sends start as one JSON line once the child is ready", async () => {
    const { result, send, launch, written } = start({ "t.f": async () => null });
    await vi.waitFor(() => expect(written).toHaveLength(1));
    const args = launch.mock.calls[0]![0];
    expect(args).toEqual(expect.arrayContaining(["--permission", "--disallow-code-generation-from-strings", "--max-old-space-size=128"]));
    expect(args).toContain("-e");
    expect(written[0]).toBe('{"type":"hello"}\n');
    send('{"type":"ready"}\n');
    await vi.waitFor(() => expect(written).toHaveLength(2));
    expect(written[1]!.endsWith("\n")).toBe(true);
    expect(JSON.parse(written[1]!)).toEqual({ type: "start", code: "return 1;", names: ["t.f"] });
    send('{"type":"done","result":1,"logs":[]}\n');
    await expect(result).resolves.toEqual({ result: 1, logs: [] });
  });

  it("joins a line split across chunks, including inside a multi-byte character", async () => {
    const { result, send } = start();
    const bytes = encoder.encode(`${JSON.stringify({ type: "done", result: "é€😀", logs: ["a"] })}\n`);
    for (const byte of bytes) send(Uint8Array.of(byte));
    await expect(result).resolves.toEqual({ result: "é€😀", logs: ["a"] });
  });

  it("passes each log line to the log callback as it arrives", async () => {
    const fake = fakeProcess();
    const logged: string[] = [];
    const result = new StdioExecutor(async () => fake.process).execute("", {}, AbortSignal.any([]), (text) => logged.push(text));
    fake.send('{"type":"log","text":"a"}\n{"type":"log","text":"b"}\n');
    await vi.waitFor(() => expect(logged).toEqual(["a", "b"]));
    fake.send('{"type":"done","result":null,"logs":["a","b"]}\n');
    await expect(result).resolves.toEqual({ result: null, logs: ["a", "b"] });
  });

  it("accepts a well-formed done message", async () => {
    const { result, send } = start();
    send(`${JSON.stringify({ type: "done", error: { name: "Error", message: "x", line: 1 }, logs: ["a"] })}\n`);
    await expect(result).resolves.toEqual({ error: { name: "Error", message: "x", line: 1 }, logs: ["a"] });
  });

  it("rejects with CodeExecutorExited when the child exits first", async () => {
    const { result, exit } = start();
    exit({ exitCode: 134, signal: null });
    await expect(result).rejects.toMatchObject({ code: "CodeExecutorExited", message: expect.stringContaining("code 134") });
  });

  it("rejects on abort while the sandbox is still launching and kills the late process", async () => {
    const { process } = fakeProcess();
    let launched!: (child: SandboxProcess) => void;
    const controller = new AbortController();
    const reason = new Error("stop");
    const result = new StdioExecutor(() => new Promise((resolve) => launched = resolve)).execute("", {}, controller.signal);
    controller.abort(reason);
    await expect(result).rejects.toBe(reason);
    launched(process);
    await vi.waitFor(() => expect(process.kill).toHaveBeenCalled());
  });

  it("names node when the sandbox cannot find it", async () => {
    const { result, exit } = start();
    exit({ exitCode: 127, signal: null });
    const error = await result.catch((reason: unknown) => reason);
    expect(error).toMatchObject({ code: "InvalidConfiguration", message: expect.stringContaining("node") });
    expect((error as Error).message).not.toContain("stdio");
  });

  it("names two-way stdio when the child does not answer hello in time, and kills it", async () => {
    const { result, process } = start({}, { startupTimeoutMs: 50 });
    await expect(result).rejects.toMatchObject({ code: "InvalidConfiguration", message: expect.stringContaining("two-way stdio") });
    expect(process.kill).toHaveBeenCalled();
  });

  it.each([
    ["an unfinished line", "x".repeat(101)],
    ["a well-formed line", `${JSON.stringify({ type: "done", result: 1, logs: ["x".repeat(101)] })}\n`],
  ])("ends the run on %s longer than the limit and kills the child", async (_label, text) => {
    const { result, send, process } = start({}, { maxLineLength: 100 });
    send(text);
    await expect(result).rejects.toMatchObject({ code: "CodeExecutorInvalidMessage" });
    expect(process.kill).toHaveBeenCalled();
  });

  it("ends the run when stdout fails", async () => {
    const { result, fail, process } = start();
    const error = new Error("broken pipe");
    fail(error);
    await expect(result).rejects.toBe(error);
    expect(process.kill).toHaveBeenCalled();
  });
});
