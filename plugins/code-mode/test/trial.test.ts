import { Agent, Controller, createTool, type JsonObject, type JsonValue, type Tool } from "@beavory/core";
import { MockModel } from "@beavory/core/testing";
import { expect, it, vi } from "vitest";
import { z } from "zod";
import { CodeModePlugin, createRunCode } from "../src/index.js";

// The same symbol as core's `engine/trial-symbol.ts`.
const TRIAL = Symbol.for("beavory.agentTrial");
type Answer = (call: { tool: string; arguments: JsonObject; parent: string | null }, run: () => Promise<unknown>) => Promise<unknown>;
function trial(answer: Answer) {
  const calls: Parameters<Answer>[0][] = [], { signal } = new AbortController();
  Object.assign(signal, { [TRIAL]: { tool: (call, run) => { calls.push(call); return answer(call, run); }, model: (_request: unknown, run: () => unknown) => run() } satisfies { tool: Answer; model: unknown } });
  return { calls, signal };
}
let ids = 0;
function refunding() {
  const execute = vi.fn((_input: { order: number }, _context: unknown): JsonValue => ({ real: true }));
  return { execute, refund: createTool({ name: "refund", description: "Refund", inputSchema: z.object({ order: z.number() }), execute: (input, context) => execute(input, context) }) as unknown as Tool };
}
/** Runs one script through an Agent, which has a plain `codemode` tool, or the plugin when a call needs approval. */
async function script(refund: Tool, code: string, signal?: AbortSignal, approve = false) {
  const agent: Agent<any, any, any> = new Agent({
    id: `coder-${++ids}`, model: new MockModel([{ toolCalls: [{ name: "codemode", input: { code } }] }, { text: "done" }]),
    tools: approve ? {} : { codemode: createRunCode({ tools: { shop: [refund] } }) },
  });
  if (!approve) return { result: await agent.generate("hi", { signal }), agent };
  const controller = new Controller({ id: `coders-${ids}`, agent, plugins: [new CodeModePlugin({ tools: { shop: [refund] }, requireApproval: ["shop.refund"] })] });
  await controller.initialize();
  const first = await agent.generate("hi", { signal });
  const result = await agent.generate({ resume: { interrupt: first.interrupt!, value: { approved: true } } }, { signal });
  await controller.dispose();
  return { result, agent };
}
const CODE = "return await shop.refund({ order: 1 });";
const output = ({ result }: Awaited<ReturnType<typeof script>>) => result.tools[0]!.output;

it("answers an inner tool without running it", async () => {
  const { execute, refund } = refunding(), { calls, signal } = trial(async () => ({ ok: true }));
  const ran = await script(refund, CODE, signal);
  expect(output(ran)).toEqual({ result: { ok: true }, logs: [] });
  expect(execute).not.toHaveBeenCalled();
  expect(calls).toEqual([{ tool: "shop.refund", arguments: { order: 1 }, parent: ran.result.tools[0]!.id }]);
});

it("runs an inner tool once when the trial calls run, without handing it the trial", async () => {
  const { execute, refund } = refunding(), { signal } = trial((_call, run) => run());
  expect(output(await script(refund, CODE, signal))).toEqual({ result: { real: true }, logs: [] });
  expect(execute).toHaveBeenCalledTimes(1);
  expect(Object.getOwnPropertySymbols(execute.mock.calls[0]![1])).not.toContain(TRIAL);
});

it("gives the script a throw from the trial as the call's error", async () => {
  const { refund } = refunding(), { signal } = trial(async () => { throw new Error("Card expired"); });
  expect(output(await script(refund, CODE, signal))).toMatchObject({ error: { message: "Card expired" } });
});

it("does not ask for search and describe, or for an invalid input", async () => {
  const { refund } = refunding(), { calls, signal } = trial(async () => 1);
  await script(refund, 'await codemode.search("refund"); await codemode.describe("shop"); try { await shop.refund({ order: "x" }); } catch {} return 1;', signal);
  expect(calls).toEqual([]);
});

it("answers a call that a person approved in a journaled run", async () => {
  const { execute, refund } = refunding(), { calls, signal } = trial(async () => ({ ok: true }));
  const ran = await script(refund, CODE, signal, true);
  expect(ran.result.status).toBe("completed");
  expect(output(ran)).toEqual({ result: { ok: true }, logs: [] });
  expect(execute).not.toHaveBeenCalled();
  expect(calls).toHaveLength(1);
});

it("names its paths, and without a trial runs its tools", async () => {
  const { execute, refund } = refunding();
  expect((createRunCode({ tools: { shop: [refund] } }) as unknown as Record<symbol, unknown>)[TRIAL]).toMatchObject({ paths: ["shop.refund"] });
  await script(refund, CODE);
  expect(execute).toHaveBeenCalledTimes(1);
});
