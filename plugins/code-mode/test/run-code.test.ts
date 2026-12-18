import { setTimeout as delay } from "node:timers/promises";
import { createTool, ToolMessage, type JsonValue, type Tool } from "@tessar/core";
import type { ToolExecutionContext } from "@tessar/core/tool";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import type { Sandbox, SandboxSpawnOptions } from "@tessar/sandbox";
import type { CodeExecutor } from "../src/executor.js";
import { spawnNode } from "../src/host-process.js";
import { createRunCode } from "../src/index.js";
import { buildRunCode } from "../src/run-code.js";

const context = { signal: AbortSignal.any([]), toolExecutionId: "exec", emit: () => {} } as unknown as ToolExecutionContext;
const empty = z.object({});

const list = createTool({ name: "list", description: "List numbers", inputSchema: empty, execute: () => [1, 2, 3] });
const double = createTool({
  name: "double",
  description: "Double a number",
  inputSchema: z.object({ n: z.number() }),
  execute: ({ n }) => n * 2,
});

function data(result: object): unknown {
  return ((result as { content: unknown[] }).content[0] as { data: unknown }).data;
}

async function run(tools: Tool[], code: string, ctx = context, options: { timeoutMs?: number; transformResult?: (r: JsonValue) => JsonValue } = {}) {
  return data(await createRunCode({ tools, ...options }).execute({ code }, ctx));
}

describe("createRunCode", () => {
  it("runs a script that combines two tools", async () => {
    const code = "const xs = await codemode.list({}); let s = 0; for (const x of xs) s += await codemode.double({ n: x }); return s;";
    expect(await run([list, double], code)).toEqual({ result: 12, logs: [] });
  });

  it("rejects unknown tools and invalid input inside the script", async () => {
    let parseError = "";
    try {
      double.inputSchema.parse({ n: "x" });
    } catch (error) {
      parseError = (error as Error).name;
    }
    const code = `
      const names = [];
      try { await codemode.nope({}); } catch (e) { names.push(e.name); }
      try { await codemode.double({ n: "x" }); } catch (e) { names.push(e.name); }
      return names;`;
    expect(await run([double], code)).toEqual({ result: ["TypeError", parseError], logs: [] });
  });

  it("runs inner calls one at a time", async () => {
    let active = 0;
    let most = 0;
    const order: number[] = [];
    const slow = createTool({
      name: "slow",
      description: "Slow",
      inputSchema: z.object({ n: z.number() }),
      async execute({ n }) {
        most = Math.max(most, ++active);
        await delay(20);
        active--;
        order.push(n);
        return n;
      },
    });
    const code = "return await Promise.all([1, 2, 3].map(n => codemode.slow({ n })));";
    expect(await run([slow], code)).toEqual({ result: [1, 2, 3], logs: [] });
    expect(most).toBe(1);
    expect(order).toEqual([1, 2, 3]);
  });

  it("gives inner tools a derived context", async () => {
    const ids: string[] = [];
    const emitted: JsonValue[] = [];
    const probe = createTool({
      name: "probe",
      description: "Probe",
      inputSchema: empty,
      execute: (_input, ctx) => {
        ids.push(ctx.toolExecutionId);
        ctx.emit({ step: 1 });
        return null;
      },
    });
    const outer = { ...context, emit: (progress: JsonValue) => emitted.push(progress) } as ToolExecutionContext;
    await run([probe], "await codemode.probe({}); await codemode.probe({}); return 0;", outer);
    expect(ids).toEqual(["exec:0", "exec:1"]);
    expect(emitted).toContainEqual({ tool: "probe", seq: 0, progress: { step: 1 } });
  });

  it("emits a status before and after each inner call", async () => {
    const emitted: JsonValue[] = [];
    const probe = createTool({
      name: "probe",
      description: "Probe",
      inputSchema: z.object({ fail: z.boolean() }),
      execute: ({ fail }, ctx) => {
        ctx.emit({ step: 1 });
        if (fail) throw new Error("no");
        return 1;
      },
    });
    const outer = { ...context, emit: (progress: JsonValue) => emitted.push(progress) } as ToolExecutionContext;
    await run([probe], "await codemode.probe({ fail: false }); try { await codemode.probe({ fail: true }); } catch {} return 0;", outer);
    expect(emitted).toEqual([
      { tool: "probe", seq: 0, status: "started" },
      { tool: "probe", seq: 0, progress: { step: 1 } },
      { tool: "probe", seq: 0, status: "completed" },
      { tool: "probe", seq: 1, status: "started" },
      { tool: "probe", seq: 1, progress: { step: 1 } },
      { tool: "probe", seq: 1, status: "failed" },
    ]);
  });

  it("lets the script catch an inner tool's error", async () => {
    const fail = createTool({ name: "fail", description: "Fail", inputSchema: empty, execute: () => { throw new Error("boom"); } });
    expect(await run([fail], "try { await codemode.fail({}); } catch (e) { return e.message; }")).toEqual({ result: "boom", logs: [] });
  });

  it("sends {} for a call without input and keeps an explicit null", async () => {
    const code = 'const a = await codemode.list(); let b = "accepted"; try { await codemode.list(null); } catch { b = "rejected"; } return { a, b };';
    expect(await run([list], code)).toEqual({ result: { a: [1, 2, 3], b: "rejected" }, logs: [] });
  });

  it("returns text and data tool results", async () => {
    const text = createTool({ name: "text", description: "Text", inputSchema: empty, execute: () => "hello" });
    const object = createTool({ name: "object", description: "Object", inputSchema: empty, execute: () => ({ a: 1 }) });
    const image = createTool({
      name: "image",
      description: "Image",
      inputSchema: empty,
      execute: () => new ToolMessage([{ type: "image", mediaType: "image/png", data: "AAAA" }]),
    });
    const code = `
      const t = await codemode.text({});
      const o = await codemode.object({});
      let e;
      try { await codemode.image({}); } catch (err) { e = err.name; }
      return { t, o, e };`;
    expect(await run([text, object, image], code)).toEqual({
      result: { t: "hello", o: { a: 1 }, e: "UnsupportedToolResult" },
      logs: [],
    });
  });

  it("ends the run when a value exceeds the cap", async () => {
    const big = "x".repeat(1_000_001);
    const echo = createTool({ name: "echo", description: "Echo", inputSchema: z.object({ s: z.string() }), execute: ({ s }) => s.length });
    const large = createTool({ name: "large", description: "Large", inputSchema: empty, execute: () => big });
    const tools = [echo, large];
    const cases = [
      `return 1;${" ".repeat(1_000_000)}`,
      `try { await codemode.echo({ s: "x".repeat(1_000_001) }); } catch { return "caught"; }`,
      'try { await codemode.large({}); } catch { return "caught"; }',
      'return "x".repeat(1_000_001);',
    ];
    for (const code of cases) {
      const result = await run(tools, code);
      expect(result).toMatchObject({ error: { name: "CodeValueTooLarge" } });
      expect(result).toHaveProperty("logs");
    }
  });

  it("drops the oldest logs past the cap", async () => {
    const result = await run([list], 'for (let i = 0; i < 3000; i++) console.log("x".repeat(1000) + i); return null;') as { logs: string[] };
    expect(JSON.stringify(result.logs).length).toBeLessThanOrEqual(1_000_000);
    expect(result.logs[0]).toBe("[earlier console output dropped]");
    expect(result.logs.at(-1)).toBe(`${"x".repeat(1000)}2999`);
  });

  it("applies transformResult to the returned value", async () => {
    const code = "const xs = await codemode.list({}); let s = 0; for (const x of xs) s += await codemode.double({ n: x }); return s;";
    expect(await run([list, double], code, context, { transformResult: (r) => ({ wrapped: r }) }))
      .toEqual({ result: { wrapped: 12 }, logs: [] });
  });

  it("returns an error result when transformResult throws", async () => {
    const result = await run([list], "return 1;", context, { transformResult: () => { throw new RangeError("deep"); } });
    expect(result).toEqual({ error: { name: "RangeError", message: "deep" }, logs: [] });
  });

  it("rejects a suspending inner tool without CodeModePlugin", async () => {
    const ask = createTool({ name: "ask", description: "Ask", inputSchema: empty, execute: (_input, ctx) => ctx.suspend({ q: 1 }) });
    const code = "try { await codemode.ask({}); } catch (e) { return e.message; }";
    expect(await run([ask], code)).toMatchObject({ result: expect.stringContaining("CodeModePlugin") });
  });

  it("times out a synchronous loop", async () => {
    const started = Date.now();
    expect(await run([list], "while (true) {}", context, { timeoutMs: 200 })).toMatchObject({ error: { name: "CodeTimeout" } });
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it("rethrows an external abort", async () => {
    const controller = new AbortController();
    const reason = new Error("stop");
    setTimeout(() => controller.abort(reason), 100);
    const outer = { ...context, signal: controller.signal } as ToolExecutionContext;
    await expect(createRunCode({ tools: [list] }).execute({ code: "while (true) {}" }, outer)).rejects.toBe(reason);
  });

  it("works with any CodeExecutor", async () => {
    const executor: CodeExecutor = {
      execute: async (_code, fns) => ({ result: await fns.double!({ n: 4 }), logs: ["fake"] }),
    };
    const result = await buildRunCode({ tools: [double] }, undefined, executor).execute({ code: "" }, context);
    expect(data(result)).toEqual({ result: 8, logs: ["fake"] });
  });

  it("runs scripts with the sandbox's node", async () => {
    const spawned: [string, SandboxSpawnOptions | undefined][] = [];
    const sandbox: Sandbox = {
      isolation: "process",
      location: "local",
      root: ".",
      hostRoot: ".",
      start: async () => {},
      close: async () => {},
      spawn: async (file, options) => {
        spawned.push([file, options]);
        return spawnNode([...options!.args!]);
      },
    };
    const result = await createRunCode({ tools: [double], sandbox }).execute({ code: "return await codemode.double({ n: 1 });" }, context);
    expect(data(result)).toEqual({ result: 2, logs: [] });
    expect(spawned).toEqual([["node", { args: expect.arrayContaining(["--permission", "--disallow-code-generation-from-strings", "--max-old-space-size=128"]) }]]);
  });

  it("ends the run on timeout or cap whatever error the executor rejects with", async () => {
    // A sandbox executor may reject with its own error on abort instead of signal.reason.
    const stubborn = (call?: (fns: Parameters<CodeExecutor["execute"]>[1]) => void): CodeExecutor => ({
      execute: (_code, fns, signal) => new Promise((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(new Error("sandbox stopped")), { once: true });
        call?.(fns);
      }),
    });
    const echo = createTool({ name: "echo", description: "Echo", inputSchema: z.object({ s: z.string() }), execute: ({ s }) => s.length });
    const timedOut = await buildRunCode({ tools: [list], timeoutMs: 50 }, undefined, stubborn()).execute({ code: "" }, context);
    expect(data(timedOut)).toMatchObject({ error: { name: "CodeTimeout" } });
    const tooLarge = await buildRunCode({ tools: [echo] }, undefined, stubborn((fns) => void fns.echo!({ s: "x".repeat(1_000_001) }).catch(() => {})))
      .execute({ code: "" }, context);
    expect(data(tooLarge)).toMatchObject({ error: { name: "CodeValueTooLarge" } });
  });

  it("aborts inner calls with an Error once the run finishes", async () => {
    let signal: AbortSignal | undefined;
    const keep = createTool({ name: "keep", description: "Keep", inputSchema: empty, execute: (_input, ctx) => { signal = ctx.signal; return 1; } });
    await run([keep], "return await codemode.keep({});");
    expect(signal?.aborted).toBe(true);
    expect(signal?.reason).toBeInstanceOf(Error);
  });

  it("validates options", () => {
    const invalid = { code: "InvalidConfiguration" };
    expect(() => createRunCode({ tools: [] })).toThrow(expect.objectContaining(invalid));
    expect(() => createRunCode({ tools: [list, list] })).toThrow(expect.objectContaining(invalid));
    expect(() => buildRunCode({ tools: [list], requireApproval: ["nope"] }))
      .toThrow(expect.objectContaining({ ...invalid, message: expect.stringContaining("not in tools") }));
    expect(() => createRunCode({ tools: [list], timeoutMs: 0 })).toThrow(expect.objectContaining(invalid));
    expect(() => createRunCode({ tools: [list], timeoutMs: 2_147_483_648 })).toThrow(expect.objectContaining(invalid));
    // @ts-expect-error The executor option was removed in favour of sandbox.
    expect(() => createRunCode({ tools: [list], executor: {} })).toThrow(expect.objectContaining({ ...invalid, message: expect.stringContaining("sandbox") }));
    expect(() => createRunCode({ tools: [list], sandbox: {} as Sandbox })).toThrow(expect.objectContaining({ ...invalid, message: expect.stringContaining("sandbox") }));
    expect(() => createRunCode({ tools: [list], requireApproval: ["list"] }))
      .toThrow(expect.objectContaining({ ...invalid, message: expect.stringContaining("CodeModePlugin") }));
  });

  it("names the tool run_code with a strict code input and a resume method", () => {
    const tool = createRunCode({ tools: [list] });
    expect(tool.name).toBe("run_code");
    expect(tool.inputSchema.safeParse({ code: "", extra: 1 }).success).toBe(false);
    expect(tool.resume).toBeTypeOf("function");
    expect(tool.resumeSchema).toBeUndefined();
  });
});
