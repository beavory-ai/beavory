import type { JsonValue } from "@tessar/core";
import type { SandboxProcess } from "@tessar/sandbox";
import { describe, expect, it } from "vitest";
import type { CodeFunctions } from "../src/executor.js";
import { spawnNode } from "../src/host-process.js";
import { StdioExecutor } from "../src/stdio-executor.js";

function run(code: string, fns: CodeFunctions = {}, signal = AbortSignal.any([])) {
  return new StdioExecutor(async (args) => spawnNode(args)).execute(code, fns, signal);
}

describe("StdioExecutor on the host", () => {
  it("returns the script's value and console output", async () => {
    const fns = { add: async (i: JsonValue) => (i as { x: number }).x + 1 };
    await expect(
      run('console.log("a", 1); return { ok: await codemode.add({ x: 2 }) };', fns),
    ).resolves.toEqual({ result: { ok: 3 }, logs: ["a 1"] });
  });

  it("returns a thrown error with its script line", async () => {
    await expect(run('const a = 1;\nthrow new RangeError("bad");')).resolves.toEqual({
      error: { name: "RangeError", message: "bad", line: 2 },
      logs: [],
    });
  });

  it("returns non-Error throws as errors", async () => {
    const text = await run('throw "x";');
    expect(text).toMatchObject({ error: { name: "Error", message: "x" } });
    const object = await run("throw { a: 1 };");
    expect(object).toMatchObject({ error: { name: "Error", message: '{"a":1}' } });
  });

  it("returns null for undefined and an error for non-JSON values", async () => {
    await expect(run("return undefined;")).resolves.toEqual({ result: null, logs: [] });
    expect(await run("return 1n;")).toHaveProperty("error");
    expect(await run("const o = {}; o.o = o; return o;")).toHaveProperty("error");
  });

  it("rejects a function call into the script as a rejected promise", async () => {
    const fns = { f: async () => { throw new Error("nope"); } };
    await expect(
      run("try { await codemode.f({}); } catch (e) { return e.message; }", fns),
    ).resolves.toEqual({ result: "nope", logs: [] });
  });

  it("turns a non-JSON fn result into a rejected call", async () => {
    const fns = { f: async () => 1n as unknown as JsonValue };
    await expect(
      run('try { await codemode.f({}); return "no"; } catch (e) { return "caught"; }', fns),
    ).resolves.toEqual({ result: "caught", logs: [] });
  });

  it("survives a fn that throws a value String() cannot convert", async () => {
    const fns = { f: async () => { throw Object.create(null); } };
    await expect(
      run("try { await codemode.f({}); } catch (e) { return e.message; }", fns),
    ).resolves.toEqual({ result: "[object Object]", logs: [] });
  });

  it("carries long multi-byte values both ways", async () => {
    const text = "é€😀".repeat(100_000);
    const fns = { echo: async (input: JsonValue) => input };
    await expect(run(`const t = ${JSON.stringify(text)}; const back = await codemode.echo({ t }); return back.t === t ? back.t : "changed";`, fns))
      .resolves.toEqual({ result: text, logs: [] });
  });

  it("keeps calls in invocation order", async () => {
    const inputs: JsonValue[] = [];
    const fns = { f: async (input: JsonValue) => { inputs.push(input); return null; } };
    await run("await Promise.all([codemode.f({ n: 1 }), codemode.f({ n: 2 })]);", fns);
    expect(inputs).toEqual([{ n: 1 }, { n: 2 }]);
  });

  it("denies require, process, eval, Function and file access", async () => {
    await expect(run('return typeof require === "undefined";')).resolves.toEqual({ result: true, logs: [] });
    await expect(run('return typeof process === "undefined";')).resolves.toEqual({ result: true, logs: [] });
    expect(await run('require("node:fs");')).toHaveProperty("error");
    expect(await run("return process.env;")).toHaveProperty("error");
    expect(await run('return eval("1");')).toHaveProperty("error");
    expect(await run('return (() => {}).constructor("return 1")();')).toHaveProperty("error");
    expect(await run('return await import("node:fs");')).toHaveProperty("error");
  });

  it("stops the child on abort", async () => {
    const started = Date.now();
    const controller = new AbortController();
    const reason = new Error("stop");
    setTimeout(() => controller.abort(reason), 100);
    await expect(run("while (true) {}", {}, controller.signal)).rejects.toBe(reason);
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it.each([
    ["stdin never reaches the child", (child: SandboxProcess): SandboxProcess => ({ ...child, stdin: new WritableStream() })],
    ["stdout never comes back", (child: SandboxProcess): SandboxProcess => ({ ...child, stdout: new ReadableStream() })],
  ])("fails with InvalidConfiguration when %s", async (_label, broken) => {
    const started = Date.now();
    const executor = new StdioExecutor(async (args) => broken(spawnNode(args)), { startupTimeoutMs: 1_000 });
    await expect(executor.execute("return 1;", {}, AbortSignal.any([])))
      .rejects.toMatchObject({ code: "InvalidConfiguration", message: expect.stringContaining("two-way stdio") });
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it("rejects with CodeExecutorExited when the child dies", async () => {
    const error = await run("const a = []; while (true) a.push(new Array(1e6).fill(1));").then(
      () => undefined,
      (reason: unknown) => reason,
    );
    expect(error).toMatchObject({ code: "CodeExecutorExited" });
    expect((error as Error).message).toMatch(/with (code -?\d+|signal [A-Z]+)\.$/);
  }, 30_000);
});
