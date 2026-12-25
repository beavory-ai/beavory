import { setTimeout as delay } from "node:timers/promises";
import { createTool, ToolMessage, type JsonValue, type Tool } from "@beavory/core";
import type { ToolExecutionContext } from "@beavory/core/tool";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import type { Sandbox, SandboxSpawnOptions } from "@beavory/sandbox";
import type { CodeExecutor } from "../src/executor.js";
import { spawnNode } from "../src/host-process.js";
import { createRunCode } from "../src/index.js";
import { renderToolDeclaration } from "../src/declarations.js";
import { buildRunCode } from "../src/run-code.js";

const context = { signal: AbortSignal.any([]), toolExecutionId: "exec", progress: () => { } } as unknown as ToolExecutionContext;
const empty = z.object({});

const list = createTool({ name: "list", description: "List numbers", inputSchema: empty, execute: () => [1, 2, 3] });
const double = createTool({
  name: "double",
  description: "Double a number",
  inputSchema: z.object({ n: z.number() }),
  execute: ({ n }) => n * 2,
});

function data(result: object): unknown {
  return ((result as { message: { content: unknown[] } }).message.content[0] as { data: unknown }).data;
}

async function run(tools: Record<string, Tool[]>, code: string, ctx = context, options: { timeoutMs?: number; transformResult?: (r: JsonValue) => JsonValue } = {}) {
  return data(await createRunCode({ tools, ...options }).execute({ code }, ctx));
}

describe("createRunCode", () => {
  it("runs a script that combines two tools", async () => {
    const code = "const xs = await t.list({}); let s = 0; for (const x of xs) s += await t.double({ n: x }); return s;";
    expect(await run({ t: [list, double] }, code)).toEqual({ result: 12, logs: [] });
  });

  it("calls a tool by its path and explains a missing one", async () => {
    const emitted: JsonValue[] = [];
    const inputs: unknown[] = [];
    const listEvents = createTool({
      name: "listEvents",
      description: "List events",
      inputSchema: z.object({ from: z.string() }),
      execute: (input) => { inputs.push(input); return ["e1"]; },
    });
    const outer = { ...context, progress: (progress: JsonValue) => emitted.push(progress) } as ToolExecutionContext;
    const code = 'const a = await calendar.listEvents({ from: "a" }); try { await calendar.lisEvents({}); } catch (e) { return [a, e.message]; }';
    expect(await run({ calendar: [listEvents] }, code, outer)).toEqual({
      result: [["e1"], 'calendar.lisEvents is not a function. Use codemode.search("...") or codemode.describe("calendar").'],
      logs: [],
    });
    expect(inputs).toEqual([{ from: "a" }]);
    expect(emitted).toContainEqual({ tool: "calendar.listEvents", seq: 0, status: "completed" });
  });

  it("rejects invalid input with the validation message and the tool's declaration", async () => {
    const listEvents = createTool({
      name: "listEvents",
      description: "List events",
      inputSchema: z.object({ from: z.string() }),
      execute: () => [],
    });
    const zodMessage = z.prettifyError(listEvents.inputSchema.safeParse({ from: 1 }).error!);
    const result = await run({ calendar: [listEvents] }, "try { await calendar.listEvents({ from: 1 }); } catch (e) { return e.message; }");
    const message = (result as { result: string }).result;
    expect(message).toContain(zodMessage);
    expect(message).toContain(renderToolDeclaration("calendar.listEvents", listEvents, false));
  });

  it("surfaces an inner tool's outputSchema failure as InvalidData", async () => {
    const bad = createTool({
      name: "bad",
      description: "Bad",
      inputSchema: empty,
      outputSchema: z.object({ n: z.number() }),
      execute: () => ({ n: "x" }) as unknown as { n: number },
    });
    const result = await run({ t: [bad] }, "try { await t.bad({}); } catch (e) { return e.name; }");
    expect(result).toEqual({ result: "InvalidData", logs: [] });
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
    const code = "return await Promise.all([1, 2, 3].map(n => t.slow({ n })));";
    expect(await run({ t: [slow] }, code)).toEqual({ result: [1, 2, 3], logs: [] });
    expect(most).toBe(1);
    expect(order).toEqual([1, 2, 3]);
  });

  it("gives inner tools a derived context", async () => {
    const ids: string[] = [];
    const emitted: JsonValue[] = [];
    const probe = createTool({
      progressSchema: z.json(),
      name: "probe",
      description: "Probe",
      inputSchema: empty,
      execute: (_input, ctx) => {
        ids.push(ctx.toolExecutionId);
        ctx.progress({ step: 1 });
        return null;
      },
    });
    const outer = { ...context, progress: (progress: JsonValue) => emitted.push(progress) } as ToolExecutionContext;
    await run({ t: [probe] }, "await t.probe({}); await t.probe({}); return 0;", outer);
    expect(ids).toEqual(["exec:0", "exec:1"]);
    expect(emitted).toContainEqual({ tool: "t.probe", seq: 0, progress: { step: 1 } });
  });

  it("emits a status before and after each inner call", async () => {
    const emitted: JsonValue[] = [];
    const probe = createTool({
      progressSchema: z.json(),
      name: "probe",
      description: "Probe",
      inputSchema: z.object({ fail: z.boolean() }),
      execute: ({ fail }, ctx) => {
        ctx.progress({ step: 1 });
        if (fail) throw new Error("no");
        return 1;
      },
    });
    const outer = { ...context, progress: (progress: JsonValue) => emitted.push(progress) } as ToolExecutionContext;
    await run({ t: [probe] }, "await t.probe({ fail: false }); try { await t.probe({ fail: true }); } catch {} return 0;", outer);
    expect(emitted).toEqual([
      { tool: "t.probe", seq: 0, status: "started" },
      { tool: "t.probe", seq: 0, progress: { step: 1 } },
      { tool: "t.probe", seq: 0, status: "completed" },
      { tool: "t.probe", seq: 1, status: "started" },
      { tool: "t.probe", seq: 1, progress: { step: 1 } },
      { tool: "t.probe", seq: 1, status: "failed" },
    ]);
  });

  it("reports console lines as progress while the script runs, flushed before each call status", async () => {
    const tool = createRunCode({ tools: { t: [list] } });
    const emitted: JsonValue[] = [];
    const outer = { ...context, progress: (progress: JsonValue) => emitted.push(tool.checkProgress(progress)) } as ToolExecutionContext;
    const result = data(await tool.execute({ code: 'console.log("a", 1); console.log("b"); await t.list({}); console.warn({ c: 2 }); return 0;' }, outer));
    expect(result).toEqual({ result: 0, logs: ["a 1", "b", "{ c: 2 }"] });
    expect(emitted).toEqual([
      { logs: ["a 1", "b"] },
      { tool: "t.list", seq: 0, status: "started" },
      { tool: "t.list", seq: 0, status: "completed" },
      { logs: ["{ c: 2 }"] },
    ]);
  });

  it("gathers many console lines into few progress events", async () => {
    const emitted: { logs: string[] }[] = [];
    const outer = { ...context, progress: (progress: JsonValue) => emitted.push(progress as { logs: string[] }) } as ToolExecutionContext;
    await run({ t: [list] }, "for (let i = 0; i < 2000; i++) console.log(i); return 0;", outer);
    expect(emitted.flatMap(({ logs }) => logs)).toEqual(Array.from({ length: 2000 }, (_, i) => String(i)));
    expect(emitted.length).toBeLessThan(10);
  });

  it("stops reporting console lines once they would pass the log cap", async () => {
    const emitted: { logs: string[] }[] = [];
    const outer = { ...context, progress: (progress: JsonValue) => emitted.push(progress as { logs: string[] }) } as ToolExecutionContext;
    await run({ t: [list] }, 'for (let i = 0; i < 3000; i++) console.log("x".repeat(1000) + i); return null;', outer);
    const reported = emitted.flatMap(({ logs }) => logs);
    expect(JSON.stringify(reported).length).toBeLessThanOrEqual(1_000_000);
    expect(reported).toEqual(Array.from({ length: reported.length }, (_, i) => "x".repeat(1000) + i));
    expect(reported.length).toBeGreaterThan(900);
  });

  it("reports no console line after one that does not fit the log cap", async () => {
    const emitted: JsonValue[] = [];
    const outer = { ...context, progress: (progress: JsonValue) => emitted.push(progress) } as ToolExecutionContext;
    await run({ t: [list] }, 'console.log("a"); console.log("x".repeat(1_000_000)); console.log("y"); return 0;', outer);
    expect(emitted).toEqual([{ logs: ["a"] }]);
  });

  it("lets the script catch an inner tool's error", async () => {
    const fail = createTool({ name: "fail", description: "Fail", inputSchema: empty, execute: () => { throw new Error("boom"); } });
    expect(await run({ t: [fail] }, "try { await t.fail({}); } catch (e) { return e.message; }")).toEqual({ result: "boom", logs: [] });
  });

  it("sends {} for a call without input and keeps an explicit null", async () => {
    const code = 'const a = await t.list(); let b = "accepted"; try { await t.list(null); } catch { b = "rejected"; } return { a, b };';
    expect(await run({ t: [list] }, code)).toEqual({ result: { a: [1, 2, 3], b: "rejected" }, logs: [] });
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
      const text = await t.text({});
      const o = await t.object({});
      let e;
      try { await t.image({}); } catch (err) { e = err.name; }
      return { t: text, o, e };`;
    expect(await run({ t: [text, object, image] }, code)).toEqual({
      result: { t: "hello", o: { a: 1 }, e: "UnsupportedToolResult" },
      logs: [],
    });
  });

  it("ends the run when a value exceeds the cap", async () => {
    const big = "x".repeat(1_000_001);
    const echo = createTool({ name: "echo", description: "Echo", inputSchema: z.object({ s: z.string() }), execute: ({ s }) => s.length });
    const large = createTool({ name: "large", description: "Large", inputSchema: empty, execute: () => big });
    const tools = { t: [echo, large] };
    const cases = [
      `return 1;${" ".repeat(1_000_000)}`,
      `try { await t.echo({ s: "x".repeat(1_000_001) }); } catch { return "caught"; }`,
      'try { await t.large({}); } catch { return "caught"; }',
      'return "x".repeat(1_000_001);',
    ];
    for (const code of cases) {
      const result = await run(tools, code);
      expect(result).toMatchObject({ error: { name: "CodeValueTooLarge" } });
      expect(result).toHaveProperty("logs");
    }
  });

  it("drops the oldest logs past the cap", async () => {
    const result = await run({ t: [list] }, 'for (let i = 0; i < 3000; i++) console.log("x".repeat(1000) + i); return null;') as { logs: string[] };
    expect(JSON.stringify(result.logs).length).toBeLessThanOrEqual(1_000_000);
    expect(result.logs[0]).toBe("[earlier console output dropped]");
    expect(result.logs.at(-1)).toBe(`${"x".repeat(1000)}2999`);
  });

  it("applies transformResult to the returned value", async () => {
    const code = "const xs = await t.list({}); let s = 0; for (const x of xs) s += await t.double({ n: x }); return s;";
    expect(await run({ t: [list, double] }, code, context, { transformResult: (r) => ({ wrapped: r }) }))
      .toEqual({ result: { wrapped: 12 }, logs: [] });
  });

  it("returns an error result when transformResult throws", async () => {
    const result = await run({ t: [list] }, "return 1;", context, { transformResult: () => { throw new RangeError("deep"); } });
    expect(result).toEqual({ error: { name: "RangeError", message: "deep" }, logs: [] });
  });

  it("fails with InvalidData when transformResult returns a value the output schema rejects", async () => {
    await expect(createRunCode({ tools: { t: [list] }, transformResult: () => undefined as never }).execute({ code: "return 1;" }, context))
      .rejects.toMatchObject({ code: "InvalidData", details: { target: "toolOutput" } });
  });

  it("rejects a suspending inner tool without CodeModePlugin", async () => {
    const ask = createTool({ payloadSchema: z.json(), responseSchema: z.json(), name: "ask", description: "Ask", inputSchema: empty, execute: (_input, ctx) => ctx.suspend({ q: 1 }) });
    const code = "try { await t.ask({}); } catch (e) { return e.message; }";
    expect(await run({ t: [ask] }, code)).toMatchObject({ result: expect.stringContaining("CodeModePlugin") });
  });

  it("reports an inner tool's invalid progress and payload as InvalidData with their target", async () => {
    const badProgress = createTool({ name: "p", description: "P", inputSchema: empty, progressSchema: z.object({ n: z.number() }), execute: (_input, ctx) => { ctx.progress({ n: "x" } as never); return 1; } });
    const badPayload = createTool({ name: "s", description: "S", inputSchema: empty, payloadSchema: z.object({ n: z.number() }), responseSchema: z.string(), execute: (_input, ctx) => ctx.suspend({ n: "x" } as never) });
    const noPayload = createTool({ name: "q", description: "Q", inputSchema: empty, responseSchema: z.string(), execute: (_input, ctx) => (ctx.suspend as (payload?: JsonValue) => never)({ n: 1 }) });
    const code = (name: string) => `try { await t.${name}({}); } catch (e) { return e.name + ": " + e.message; }`;
    expect(await run({ t: [badProgress] }, code("p"))).toMatchObject({ result: expect.stringMatching(/^InvalidData: progress does not match/) });
    expect(await run({ t: [badPayload] }, code("s"))).toMatchObject({ result: expect.stringMatching(/^InvalidData: payload does not match/) });
    expect(await run({ t: [noPayload] }, code("q"))).toMatchObject({ result: expect.stringMatching(/^InvalidData: payload does not match.*no payloadSchema/) });
  });

  it("times out a synchronous loop", async () => {
    const started = Date.now();
    expect(await run({ t: [list] }, "while (true) {}", context, { timeoutMs: 200 })).toMatchObject({ error: { name: "CodeTimeout" } });
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it("rethrows an external abort", async () => {
    const controller = new AbortController();
    const reason = new Error("stop");
    setTimeout(() => controller.abort(reason), 100);
    const outer = { ...context, signal: controller.signal } as ToolExecutionContext;
    await expect(createRunCode({ tools: { t: [list] } }).execute({ code: "while (true) {}" }, outer)).rejects.toBe(reason);
  });

  it("works with any CodeExecutor", async () => {
    const executor: CodeExecutor = {
      execute: async (_code, fns) => ({ result: await fns["t.double"]!({ n: 4 }), logs: ["fake"] }),
    };
    const result = await buildRunCode({ tools: { t: [double] } }, undefined, executor).execute({ code: "" }, context);
    expect(data(result)).toEqual({ result: 8, logs: ["fake"] });
  });

  it("runs scripts with the sandbox's node", async () => {
    const spawned: [string, SandboxSpawnOptions | undefined][] = [];
    const sandbox: Sandbox = {
      isolation: "process",
      location: "local",
      root: ".",
      hostRoot: ".",
      start: async () => { },
      close: async () => { },
      spawn: async (file, options) => {
        spawned.push([file, options]);
        return spawnNode([...options!.args!]);
      },
    };
    const result = await createRunCode({ tools: { t: [double] }, sandbox }).execute({ code: "return await t.double({ n: 1 });" }, context);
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
    const timedOut = await buildRunCode({ tools: { t: [list] }, timeoutMs: 50 }, undefined, stubborn()).execute({ code: "" }, context);
    expect(data(timedOut)).toMatchObject({ error: { name: "CodeTimeout" } });
    const tooLarge = await buildRunCode({ tools: { t: [echo] } }, undefined, stubborn((fns) => void fns["t.echo"]!({ s: "x".repeat(1_000_001) }).catch(() => { })))
      .execute({ code: "" }, context);
    expect(data(tooLarge)).toMatchObject({ error: { name: "CodeValueTooLarge" } });
  });

  it("aborts inner calls with an Error once the run finishes", async () => {
    let signal: AbortSignal | undefined;
    const keep = createTool({ name: "keep", description: "Keep", inputSchema: empty, execute: (_input, ctx) => { signal = ctx.signal; return 1; } });
    await run({ t: [keep] }, "return await t.keep({});");
    expect(signal?.aborted).toBe(true);
    expect(signal?.reason).toBeInstanceOf(Error);
  });

  it("validates options", () => {
    const invalid = { code: "InvalidConfiguration" };
    const rejects = (options: Parameters<typeof buildRunCode>[0]) => expect(() => buildRunCode(options)).toThrow(expect.objectContaining(invalid));
    rejects({ tools: {} });
    // @ts-expect-error tools is a record of namespaces.
    rejects({ tools: [list] });
    for (const name of ["", "codemode", "console", "Math", "JSON", "globalThis", "1abc", "a-b", "class", "await", "__proto__"])
      rejects({ tools: { [name]: [list] } });
    rejects({ tools: { t: [] } });
    rejects({ tools: { t: [list, list] } });
    expect(() => buildRunCode({ tools: { a: [list], b: [list] } })).not.toThrow();
    rejects({ tools: { mail: [list] }, requireApproval: ["mail.nope"] });
    rejects({ tools: { mail: [list] }, requireApproval: ["list"] });
    expect(() => createRunCode({ tools: { t: [list] }, timeoutMs: 0 })).toThrow(expect.objectContaining(invalid));
    expect(() => createRunCode({ tools: { t: [list] }, timeoutMs: 2_147_483_648 })).toThrow(expect.objectContaining(invalid));
    // @ts-expect-error The executor option was removed in favour of sandbox.
    expect(() => createRunCode({ tools: { t: [list] }, executor: {} })).toThrow(expect.objectContaining({ ...invalid, message: expect.stringContaining("sandbox") }));
    expect(() => createRunCode({ tools: { t: [list] }, sandbox: {} as Sandbox })).toThrow(expect.objectContaining({ ...invalid, message: expect.stringContaining("sandbox") }));
    expect(() => createRunCode({ tools: { t: [list] }, requireApproval: ["t.list"] }))
      .toThrow(expect.objectContaining({ ...invalid, message: expect.stringContaining("CodeModePlugin") }));
  });

  it("names the tool codemode with a strict code input and a resume method", () => {
    const tool = createRunCode({ tools: { t: [list] } });
    expect(tool.name).toBe("codemode");
    expect(tool.inputJsonSchema).toMatchObject({ type: "object", properties: { code: { type: "string" } }, required: ["code"] });
    expect(tool.inputSchema.safeParse({ code: "", extra: 1 }).success).toBe(false);
    expect(tool.resume).toBeTypeOf("function");
    expect(tool.responseSchema).toBeDefined();
  });
});
