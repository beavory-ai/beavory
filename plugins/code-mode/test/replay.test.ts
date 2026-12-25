import { AssistantMessage, defineTool, HumanMessage, MessageCodec, stream as events, tool as toolHooks, ToolSuspension, type JsonValue, type ToolMessage } from "@beavory/core";
import { MockRuntime } from "../../../packages/core/src/testing/mock-runtime.js";
import { expect, it } from "vitest";
import { z } from "zod";
import { createCallEffect } from "../src/journal.js";
import { buildRunCode, type CodeModeOptions } from "../src/run-code.js";
import type { ToolSearch } from "../src/search.js";

const unwrapped = (done: unknown) => done instanceof ToolSuspension ? done : (done as { message: ToolMessage }).message;
const model = { providerId: "mock", modelId: "test" };
const any = z.looseObject({});

function callRunCode(code: string, id: string) {
  return {
    response: {
      message: MessageCodec.encode(
        new AssistantMessage([{ type: "tool-call", toolCallId: id, toolName: "codemode", arguments: { code } }]),
      ),
    },
  };
}

function fixture() {
  const calls: Record<string, JsonValue[]> = { read: [], send: [], ask: [] };
  const read = defineTool({
    name: "read",
    description: "Read",
    inputSchema: any,
    execute: (input) => {
      calls.read!.push(input as JsonValue);
      return 42;
    },
  });
  const send = defineTool({
    name: "send",
    description: "Send",
    inputSchema: any,
    execute: (input) => {
      calls.send!.push(input as JsonValue);
      return "ok";
    },
  });
  const ask = defineTool({
    payloadSchema: z.json(),
    name: "ask",
    description: "Ask",
    inputSchema: z.object({}),
    responseSchema: z.string(),
    execute: (input, context) => {
      calls.ask!.push(input);
      return context.suspend({ question: "?" });
    },
    resume: (response) => response.toUpperCase(),
  });
  return { calls, read, send, ask };
}

/**
 * Runs the scripted model calling codemode with each code, answering each suspension with the next response.
 * `resumeOptions` stands for a deployment whose configuration changed before the resume.
 */
async function drive(options: CodeModeOptions, codes: string | string[], responses: JsonValue[] = [], resumeOptions = options) {
  let binds = 0;
  // What each journaled closure did: returned a value to store, or threw.
  const outcomes: Array<{ key: string; stored?: unknown; threw?: true }> = [];
  const progress: JsonValue[] = [];
  const scripts = [codes].flat().map((code, i) => callRunCode(code, `call-${i}`));
  const harness = await MockRuntime.create({
    modelScripts: [...scripts, { text: "done" }],
    plugins: [{
      id: "code-mode-test",
      setup(beavory) {
        const { effect, bind } = createCallEffect();
        beavory.effects.register(effect);
        const journal = {
          effect,
          bind: (key: string, run: () => Promise<JsonValue>) => {
            binds++;
            return bind(key, async () => {
              try {
                const stored = await run();
                outcomes.push({ key, stored });
                return stored;
              } catch (error) {
                outcomes.push({ key, threw: true });
                throw error;
              }
            });
          },
        };
        const first = buildRunCode(options, journal);
        const later = buildRunCode(resumeOptions, journal);
        beavory.tools.register(defineTool({
          name: first.name,
          progressSchema: first.progressSchema,
          payloadSchema: first.payloadSchema,
          responseSchema: first.responseSchema,
          description: first.description,
          inputSchema: first.inputSchema,
          execute: async (input, context) => unwrapped(await first.execute(input, context)),
          resume: async (response, input, context) => unwrapped(await later.resume!(response as never, input, context)),
        }));
      },
    }],
  });
  try {
    const thread = await harness.createThread();
    const pending: JsonValue[] = [];
    let stream = harness.admit({ kind: "input", threadId: thread.id, input: [MessageCodec.encode(new HumanMessage("go"))], model });
    for (; ;) {
      const collected = await harness.collect(stream);
      for (const e of collected) if (e.type === toolHooks.progress) progress.push((e.payload as { progress: JsonValue }).progress);
      const interrupt = collected.find((e) => e.type === events.suspended)?.payload.interrupt;
      if (!interrupt) {
        expect(collected.find((e) => e.type === events.end)!.payload.status).toBe("completed");
        break;
      }
      pending.push(interrupt.payload);
      if (pending.length > responses.length) throw new Error(`Unexpected suspension ${JSON.stringify(interrupt.payload)}`);
      stream = harness.agent.stream({ resume: { interrupt, value: responses[pending.length - 1]! } });
    }
    expect(pending).toHaveLength(responses.length);
    const data = harness.provider.calls.slice(1).map((request) => {
      const message = request.messages.findLast((m) => m.role === "tool")!;
      return (message.content[0] as { data: unknown }).data;
    });
    return { pending, data: data.at(-1), allData: data, binds, outcomes, progress };
  } finally {
    await harness.dispose();
  }
}

it("suspends before an approval tool and runs earlier calls once", async () => {
  const { calls, read, send } = fixture();
  const code = 'const a = await mail.read({}); await mail.send({ a }); return "sent";';
  const { pending, data } = await drive({ tools: { mail: [read, send] }, requireApproval: ["mail.send"] }, code, [{ approved: true }]);
  expect(pending).toEqual([{ tool: "mail.send", kind: "approval", input: { a: 42 } }]);
  expect(data).toEqual({ result: "sent", logs: [] });
  expect(calls.read).toEqual([{}]);
  expect(calls.send).toEqual([{ a: 42 }]);
});

it("ends the run when approval is declined", async () => {
  const { calls, read, send } = fixture();
  const code = 'const a = await mail.read({}); await mail.send({ a }); return "sent";';
  const { data } = await drive({ tools: { mail: [read, send] }, requireApproval: ["mail.send"] }, code, [{ approved: false }]);
  expect(data).toMatchObject({ error: { name: "CodeApprovalDeclined", message: expect.any(String) }, logs: [] });
  expect(calls.send).toEqual([]);
  expect(calls.read).toHaveLength(1);
});

it("handles two approvals in one script", async () => {
  const { calls, read, send } = fixture();
  const code = "const a = await mail.read({}); await mail.send({ n: 1 }); await mail.send({ n: 2 }); return a;";
  const { pending, data } = await drive({ tools: { mail: [read, send] }, requireApproval: ["mail.send"] }, code, [{ approved: true }, { approved: true }]);
  expect(pending).toEqual([
    { tool: "mail.send", kind: "approval", input: { n: 1 } },
    { tool: "mail.send", kind: "approval", input: { n: 2 } },
  ]);
  expect(data).toEqual({ result: 42, logs: [] });
  expect(calls.read).toHaveLength(1);
  expect(calls.send).toEqual([{ n: 1 }, { n: 2 }]);
});

it("keeps Promise.all order across replay", async () => {
  const { calls, read, send } = fixture();
  const code = "return await Promise.all([mail.read({ n: 1 }), mail.send({ n: 2 }), mail.read({ n: 3 })]);";
  const { data } = await drive({ tools: { mail: [read, send] }, requireApproval: ["mail.send"] }, code, [{ approved: true }]);
  expect(data).toEqual({ result: [42, "ok", 42], logs: [] });
  expect(calls.read).toEqual([{ n: 1 }, { n: 3 }]);
  expect(calls.send).toEqual([{ n: 2 }]);
});

it("resumes an inner tool that suspends on its own", async () => {
  const { calls, ask } = fixture();
  const { pending, data } = await drive({ tools: { mail: [ask] } }, "return await mail.ask({});", ["yes"]);
  expect(pending).toEqual([
    { tool: "mail.ask", input: {}, kind: "suspension", payload: { question: "?" }, responseJsonSchema: expect.objectContaining({ type: "string" }) },
  ]);
  expect(data).toEqual({ result: "YES", logs: [] });
  expect(calls.ask).toHaveLength(1);
});

it("asks again on an invalid response", async () => {
  const approval = fixture();
  const code = 'await mail.send({}); return "sent";';
  const first = await drive({ tools: { mail: [approval.send] }, requireApproval: ["mail.send"] }, code, [{ approved: "maybe" }, { approved: true }]);
  expect(first.pending).toHaveLength(2);
  expect(first.pending[0]).not.toHaveProperty("invalidResponse");
  expect(first.pending[1]).toMatchObject({ tool: "mail.send", kind: "approval", invalidResponse: expect.stringMatching(/./) });
  expect(first.data).toEqual({ result: "sent", logs: [] });
  expect(approval.calls.send).toHaveLength(1);

  const suspension = fixture();
  const second = await drive({ tools: { mail: [suspension.ask] } }, "return await mail.ask({});", [5, "yes"]);
  expect(second.pending[1]).toMatchObject({ tool: "mail.ask", kind: "suspension", payload: { question: "?" }, invalidResponse: expect.stringMatching(/./) });
  expect(second.data).toEqual({ result: "YES", logs: [] });
  expect(suspension.calls.ask).toHaveLength(1);
});

it("ends the run when replay diverges", async () => {
  const { calls, read, send } = fixture();
  const code = 'await mail.read({ r: Math.random() }); await mail.send({}); return "ok";';
  const { data } = await drive({ tools: { mail: [read, send] }, requireApproval: ["mail.send"] }, code, [{ approved: true }]);
  expect(data).toMatchObject({ error: { name: "CodeReplayDiverged" } });
  expect(calls.send).toEqual([]);
  expect(calls.read).toHaveLength(1);
});

it("journals inner errors so replay reproduces them", async () => {
  const { calls, send } = fixture();
  let reads = 0;
  const flaky = defineTool({
    name: "flaky",
    description: "Fails the first time",
    inputSchema: any,
    execute: () => {
      if (++reads === 1) throw new Error("boom");
      return "fine";
    },
  });
  const code = 'let m = "none"; try { m = await mail.flaky({}); } catch (e) { m = e.message; } await mail.send({}); return m;';
  const { data } = await drive({ tools: { mail: [flaky, send] }, requireApproval: ["mail.send"] }, code, [{ approved: true }]);
  expect(data).toEqual({ result: "boom", logs: [] });
  expect(reads).toBe(1);
  expect(calls.send).toHaveLength(1);
});

it("keeps calls of separate codemode executions apart", async () => {
  const { calls, read, send } = fixture();
  const code = 'const a = await mail.read({}); await mail.send({ a }); return "sent";';
  const { allData } = await drive({ tools: { mail: [read, send] }, requireApproval: ["mail.send"] }, [code, code], [{ approved: true }, { approved: true }]);
  expect(allData).toEqual([{ result: "sent", logs: [] }, { result: "sent", logs: [] }]);
  expect(calls.read).toHaveLength(2);
  expect(calls.send).toHaveLength(2);
});

it("runs directly when no tool can pause", async () => {
  const { calls, read } = fixture();
  const { data, binds } = await drive({ tools: { mail: [read] } }, "return await mail.read({});");
  expect(data).toEqual({ result: 42, logs: [] });
  expect(calls.read).toHaveLength(1);
  expect(binds).toBe(0);
});

it("runs directly when the only tool has an outputSchema", async () => {
  const typed = defineTool({ name: "typed", description: "Typed", inputSchema: any, outputSchema: z.object({ n: z.number() }), execute: () => ({ n: 1 }) });
  const { data, binds } = await drive({ tools: { mail: [typed] } }, "return await mail.typed({});");
  expect(data).toEqual({ result: { n: 1 }, logs: [] });
  expect(binds).toBe(0);
});

it("keeps an inner InvalidData's name on a journaled call", async () => {
  const { send } = fixture();
  const bad = defineTool({ name: "bad", description: "Bad", inputSchema: any, outputSchema: z.object({ n: z.number() }), execute: () => ({ n: "x" }) as never });
  const code = 'let name = "none"; try { await mail.bad({}); } catch (e) { name = e.name; } await mail.send({}); return name;';
  const { data, binds } = await drive({ tools: { mail: [bad, send] }, requireApproval: ["mail.send"] }, code, [{ approved: true }]);
  expect(data).toEqual({ result: "InvalidData", logs: [] });
  expect(binds).toBeGreaterThan(0);
});

it("checks a response to a tool without resume against its outputSchema", async () => {
  const { send } = fixture();
  const typed = defineTool({ payloadSchema: z.json(), responseSchema: z.json(), name: "typed", description: "Typed", inputSchema: any, outputSchema: z.object({ n: z.number().default(1) }), execute: (_input, context) => context.suspend({}) });
  const code = "try { return await mail.typed({}); } catch (e) { return e.name; }";
  const options = { tools: { mail: [typed, send] }, requireApproval: ["mail.send"] };
  expect((await drive(options, code, [{ n: "x" }])).data).toEqual({ result: "InvalidData", logs: [] });
  expect((await drive(options, code, [{}])).data).toEqual({ result: { n: 1 }, logs: [] });
});

it("reports progress for calls that run and none for replayed ones", async () => {
  const { read, send } = fixture();
  const code = 'const a = await mail.read({}); await mail.send({ a }); return "sent";';
  const { progress } = await drive({ tools: { mail: [read, send] }, requireApproval: ["mail.send"] }, code, [{ approved: true }]);
  expect(progress).toEqual([
    { tool: "mail.read", seq: 0, status: "started" },
    { tool: "mail.read", seq: 0, status: "completed" },
    { tool: "mail.send", seq: 1, status: "started" },
    { tool: "mail.send", seq: 1, status: "completed" },
  ]);
});

it("reports each console line once across a pause and its replay", async () => {
  const { read, send } = fixture();
  const code = 'console.log("before"); const a = await mail.read({}); console.log("read"); await mail.send({ a }); console.log("after"); return "sent";';
  const { progress, data } = await drive({ tools: { mail: [read, send] }, requireApproval: ["mail.send"] }, code, [{ approved: true }]);
  expect(data).toEqual({ result: "sent", logs: ["before", "read", "after"] });
  expect(progress.flatMap((value) => (value as { logs?: string[] }).logs ?? [])).toEqual(["before", "read", "after"]);
});

it("never stores a result over the value cap", async () => {
  const { send } = fixture();
  const large = defineTool({ name: "large", description: "Large", inputSchema: any, execute: () => "x".repeat(1_000_001) });
  const code = 'try { await mail.large({}); } catch {} await mail.send({}); return "sent";';
  const { data, outcomes } = await drive({ tools: { mail: [large, send] }, requireApproval: ["mail.send"] }, code);
  expect(data).toMatchObject({ error: { name: "CodeValueTooLarge" } });
  expect(outcomes).toEqual([{ key: expect.stringMatching(/:0$/), threw: true }]);
});

it("replays completed calls when the resuming configuration cannot pause", async () => {
  const { calls, read, send } = fixture();
  const code = 'const a = await mail.read({}); await mail.send({ a }); return "sent";';
  const { data } = await drive({ tools: { mail: [read, send] }, requireApproval: ["mail.send"] }, code, [{ approved: true }], { tools: { mail: [read, send] } });
  expect(data).toEqual({ result: "sent", logs: [] });
  expect(calls.read).toEqual([{}]);
  expect(calls.send).toEqual([{ a: 42 }]);
});

it("resumes a script that searched before it paused", async () => {
  const { calls, read, send } = fixture();
  const code = 'const r = await codemode.search("send"); await mail.send({ to: "a" }); return r.total;';
  const { pending, data } = await drive({ tools: { mail: [read, send] }, requireApproval: ["mail.send"] }, code, [{ approved: true }]);
  expect(pending).toEqual([{ tool: "mail.send", kind: "approval", input: { to: "a" } }]);
  expect(data).toEqual({ result: 1, logs: [] });
  expect(calls.send).toEqual([{ to: "a" }]);
});

it("ends with CodeReplayDiverged when a search answers differently on resume", async () => {
  const { calls, read, send } = fixture();
  let searches = 0;
  const search: ToolSearch = { search: () => [{ path: searches++ === 0 ? "mail.send" : "mail.read", score: 1 }] };
  const code = 'const r = await codemode.search("x"); const name = r.results[0].path.split(".")[1]; await mail[name]({}); return name;';
  const { data } = await drive({ tools: { mail: [read, send] }, requireApproval: ["mail.send"], search }, code, [{ approved: true }]);
  expect(data).toMatchObject({ error: { name: "CodeReplayDiverged" } });
  expect(calls.read).toEqual([]);
  expect(calls.send).toEqual([]);
});
