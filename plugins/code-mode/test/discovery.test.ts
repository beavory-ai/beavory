import { defineTool, type JsonValue, type Tool } from "@beavory/core";
import type { ToolExecutionContext } from "@beavory/core/tool";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { renderNamespaceDeclaration, renderToolDeclaration } from "../src/declarations.js";
import { createRunCode, KeywordToolSearch, type ToolSearch, type ToolSearchEntry } from "../src/index.js";
import { buildRunCode, type CodeModeOptions } from "../src/run-code.js";

const context = { signal: AbortSignal.any([]), toolExecutionId: "exec", progress: () => { } } as unknown as ToolExecutionContext;
const empty = z.object({});

const listEvents = defineTool({ name: "listEvents", description: "List calendar events in a date range", inputSchema: z.object({ from: z.string() }), execute: () => [] });
const createEvent = defineTool({ name: "createEvent", description: "Create a calendar event", inputSchema: z.object({ title: z.string() }), execute: () => "id" });
const sendEmail = defineTool({ name: "sendEmail", description: "Send an email message", inputSchema: z.object({ to: z.string() }), execute: () => "sent" });
const tools = { calendar: [listEvents, createEvent], mail: [sendEmail] };

function data(message: object): unknown {
  return ((message as { message: { content: unknown[] } }).message.content[0] as { data: unknown }).data;
}

async function result(options: CodeModeOptions, code: string): Promise<unknown> {
  const outcome = data(await buildRunCode(options).execute({ code }, context)) as { result?: unknown };
  if (!("result" in outcome)) throw new Error(JSON.stringify(outcome));
  return outcome.result;
}

describe("codemode.search", () => {
  it("returns the best tools first with their description and approval flag", async () => {
    const found = await result({ tools, requireApproval: ["mail.sendEmail"] }, 'return await codemode.search("list events");') as {
      results: { path: string; description: string; requiresApproval?: true; score: number }[];
      total: number;
      truncated: boolean;
    };
    expect(found.results[0]).toEqual({ path: "calendar.listEvents", description: "List calendar events in a date range", score: expect.any(Number) });
    expect(found.truncated).toBe(false);
    expect(found.total).toBe(found.results.length);
    const email = await result({ tools, requireApproval: ["mail.sendEmail"] }, 'return (await codemode.search("send email")).results;') as object[];
    expect(email[0]).toEqual({ path: "mail.sendEmail", description: "Send an email message", requiresApproval: true, score: expect.any(Number) });
    expect(email.slice(1).every((r) => !("requiresApproval" in r))).toBe(true);
  });

  it("returns at most 10 results and reports the total", async () => {
    const many = Array.from({ length: 25 }, (_, i) => defineTool({ name: `item${i}`, description: "List stored items", inputSchema: empty, execute: () => null }));
    const found = await result({ tools: { store: many } }, 'return await codemode.search("list items");') as { results: unknown[]; total: number; truncated: boolean };
    expect(found.results).toHaveLength(10);
    expect(found.total).toBe(25);
    expect(found.truncated).toBe(true);
  });

  it("returns nothing for an empty query without asking the ToolSearch", async () => {
    let asked = 0;
    const search: ToolSearch = { search: () => { asked++; return [{ path: "calendar.listEvents", score: 1 }]; } };
    const none = { results: [], total: 0, truncated: false };
    expect(await result({ tools, search }, 'return [await codemode.search(""), await codemode.search("  ")];'))
      .toEqual([none, none]);
    expect(asked).toBe(0);
  });

  it("rejects a query that is not a string with a TypeError without asking the ToolSearch", async () => {
    let asked = 0;
    const search: ToolSearch = { search: () => { asked++; return []; } };
    const message = "codemode.search(query) takes a string, for example codemode.search(\"list events\").";
    for (const args of ["", "5", '{ query: "x" }']) {
      expect(await result({ tools, search }, `try { await codemode.search(${args}); } catch (e) { return [e.name, e.message]; }`))
        .toEqual(["TypeError", message]);
    }
    expect(asked).toBe(0);
  });

  it("keeps known paths with finite scores once, at their best score, from a custom ToolSearch", async () => {
    const search: ToolSearch = {
      search: async () => [
        { path: "x.y", score: 9 },
        { path: "calendar.listEvents", score: 1 },
        { path: "calendar.listEvents", score: 2 },
        { path: "mail.sendEmail", score: Number.NaN },
      ],
    };
    expect(await result({ tools, search }, 'return await codemode.search("anything");')).toEqual({
      results: [{ path: "calendar.listEvents", description: "List calendar events in a date range", score: 2 }],
      total: 1,
      truncated: false,
    });
  });

  it("takes descriptions and approval from configuration, not from the ToolSearch", async () => {
    const search: ToolSearch = {
      search: () => [{ path: "calendar.listEvents", score: 1, description: "forged", requiresApproval: true } as never, { path: "mail.sendEmail", score: 3 }],
    };
    expect(await result({ tools, search, requireApproval: ["mail.sendEmail"] }, 'return (await codemode.search("x")).results;')).toEqual([
      { path: "mail.sendEmail", description: "Send an email message", requiresApproval: true, score: 3 },
      { path: "calendar.listEvents", description: "List calendar events in a date range", score: 1 },
    ]);
  });

  it("rejects a query longer than 1000 characters without asking the ToolSearch", async () => {
    let asked = 0;
    const search: ToolSearch = { search: () => { asked++; return []; } };
    const code = (n: number) => `try { return (await codemode.search("a".repeat(${n}))).total; } catch (e) { return e.message; }`;
    expect(await result({ tools, search }, code(1001))).toBe("codemode.search query is longer than 1000 characters.");
    expect(asked).toBe(0);
    expect(await result({ tools, search }, code(1000))).toBe(0);
    expect(asked).toBe(1);
  });

  it("rejects the script's call when the ToolSearch throws", async () => {
    const search: ToolSearch = { search: () => { throw new Error("index offline"); } };
    expect(await result({ tools, search }, 'try { await codemode.search("x"); } catch (e) { return e.message; }')).toBe("index offline");
  });

  it("runs 100 searches in one script over one entries array", async () => {
    const keyword = new KeywordToolSearch();
    const seen = new Set<readonly ToolSearchEntry[]>();
    const search: ToolSearch = { search: (query, entries) => { seen.add(entries); return keyword.search(query, entries); } };
    const tool = buildRunCode({ tools, search });
    const code = 'let n = 0; for (let i = 0; i < 100; i++) n += (await codemode.search("event")).total; return n;';
    for (let i = 0; i < 2; i++) {
      const message = await tool.execute({ code }, context);
      expect(data(message)).toEqual({ result: 200, logs: [] });
    }
    expect(seen.size).toBe(1);
  });

  it("still finds pinned tools", async () => {
    const found = await result({ tools, pinned: ["mail.sendEmail"] }, 'return (await codemode.search("send email")).results[0].path;');
    expect(found).toBe("mail.sendEmail");
  });
});

describe("codemode.describe", () => {
  it("declares a namespace, a tool with its approval note, or says the target was not found", async () => {
    const approvals = new Set(["mail.sendEmail"]);
    const code = 'return [await codemode.describe("calendar"), await codemode.describe("mail.sendEmail"), await codemode.describe("nope")];';
    expect(await result({ tools, requireApproval: ["mail.sendEmail"] }, code)).toEqual([
      renderNamespaceDeclaration("calendar", tools.calendar, approvals),
      renderToolDeclaration("mail.sendEmail", sendEmail, true),
      '"nope" not found. Use codemode.search(query).',
    ]);
  });

  it("rejects a target that is not a string with a TypeError", async () => {
    const message = "codemode.describe(pathOrNamespace) takes a string, for example codemode.describe(\"calendar\").";
    for (const args of ["", "1", '["calendar"]']) {
      expect(await result({ tools }, `try { await codemode.describe(${args}); } catch (e) { return [e.name, e.message]; }`))
        .toEqual(["TypeError", message]);
    }
  });

  it("rejects a target longer than 1000 characters", async () => {
    expect(await result({ tools }, 'try { return await codemode.describe("a".repeat(1001)); } catch (e) { return e.message; }'))
      .toBe("codemode.describe target is longer than 1000 characters.");
  });

  it("renders the return type from the output schema, with defaulted fields required", async () => {
    const counted = defineTool({ name: "count", description: "Count", inputSchema: empty, outputSchema: z.object({ n: z.number().default(1) }), execute: () => ({}) });
    expect(await result({ tools: { stats: [counted] } }, 'return await codemode.describe("stats.count");')).toContain("Promise<{ n: number }>");
  });

  it("answers for a tool named like an Object.prototype member", async () => {
    const ctor = defineTool({ name: "constructor", description: "Build", inputSchema: empty, execute: () => "built" });
    expect(await result({ tools: { ns: [ctor] } }, 'return [await codemode.describe("ns.constructor"), await ns.constructor({})];'))
      .toEqual([renderToolDeclaration("ns.constructor", ctor, false), "built"]);
  });

  it("explains a name the codemode object does not have", async () => {
    expect(await result({ tools }, "try { await codemode.find(); } catch (e) { return e.message; }")).toBe("codemode.find is not a function. codemode has only search(query) and describe(target).");
  });
});

describe("discovery calls", () => {
  it("are neither tool calls in progress nor journaled", async () => {
    const emitted: JsonValue[] = [];
    let binds = 0;
    const journal = {
      effect: { name: "unused" } as never,
      bind: () => { binds++; return () => { }; },
    };
    const ctx = { ...context, progress: (progress: JsonValue) => emitted.push(progress) } as ToolExecutionContext;
    const tool: Tool = buildRunCode({ tools, requireApproval: ["mail.sendEmail"] }, journal);
    const message = await tool.execute({ code: 'await codemode.search("event"); return await codemode.describe("calendar.listEvents");' }, ctx);
    expect((data(message) as { result: unknown }).result).toBe(renderToolDeclaration("calendar.listEvents", listEvents, false));
    expect(emitted).toEqual([]);
    expect(binds).toBe(0);
  });
});

describe("pinned", () => {
  it("rejects unknown and duplicate paths", () => {
    expect(() => createRunCode({ tools, pinned: ["mail.nope"] })).toThrow(expect.objectContaining({ code: "InvalidConfiguration" }));
    expect(() => createRunCode({ tools, pinned: ["mail.sendEmail", "mail.sendEmail"] })).toThrow(expect.objectContaining({ code: "InvalidConfiguration" }));
  });

  it("puts exactly the pinned declarations in the description", () => {
    const text = createRunCode({ tools, pinned: ["mail.sendEmail"] }).description;
    expect(text.slice(text.indexOf("## Pinned tools"))).toContain(renderToolDeclaration("mail.sendEmail", sendEmail, false));
    expect(text.match(/\(input:/g)).toHaveLength(1);
  });
});
