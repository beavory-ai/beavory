import { createTool } from "@beavory/core";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { renderNamespaceDeclaration, renderToolDeclaration, runCodeDescription } from "../src/declarations.js";

const renderDeclarations = (tools: ReturnType<typeof tool>[]) => renderNamespaceDeclaration("ns", tools, new Set());

const tool = (name: string, schema: z.ZodType, description = "A tool") =>
  createTool({ name, description, inputSchema: schema, execute: async () => null });

describe("declarations", () => {
  it("declares objects with required and optional properties", () => {
    const out = renderDeclarations([
      tool("create_event", z.object({ title: z.string(), start: z.string(), notes: z.string().optional() }), "Create a calendar event"),
    ]);
    expect(out).toContain("/** Create a calendar event */");
    expect(out).toContain("create_event(input: { title: string; start: string; notes?: string }): Promise<unknown>;");
  });

  it("comments properties with their description", () => {
    const out = renderDeclarations([
      tool("t", z.object({ limit: z.number().describe("Max items, 1-100"), note: z.string().describe("a */ b\n c") })),
    ]);
    expect(out).toContain("t(input: { /** Max items, 1-100 */ limit: number; /** a * / b c */ note: string }): Promise<unknown>;");
  });

  it("maps arrays, enums, unions, numbers, booleans and null", () => {
    const out = renderDeclarations([
      tool("t", z.object({ ids: z.array(z.number()), kind: z.enum(["a", "b"]), v: z.union([z.string(), z.boolean()]), n: z.null() })),
    ]);
    expect(out).toContain("ids: number[]; kind: \"a\" | \"b\"; v: string | boolean; n: null");
  });

  it("falls back to unknown", () => {
    const out = renderDeclarations([tool("t", z.object({ r: z.record(z.string(), z.any()) }))]);
    expect(out).toMatch(/r: (unknown|\{ \[key: string\]: unknown \})/);
  });

  it("quotes names that are not identifiers", () => {
    expect(renderDeclarations([tool("my-tool", z.object({}))])).toContain("\"my-tool\"(input: ");
  });

  it("renders the return type from outputJsonSchema, unknown without one, and an approval note", () => {
    const listEvents = createTool({
      name: "listEvents",
      description: "List events",
      inputSchema: z.object({ from: z.string() }),
      outputSchema: z.object({ events: z.array(z.object({ id: z.string() })) }),
      execute: async () => ({ events: [] }),
    });
    expect(renderToolDeclaration("calendar.listEvents", listEvents, false))
      .toBe("/** List events */\nlistEvents(input: { from: string }): Promise<{ events: { id: string }[] }>;");
    expect(renderToolDeclaration("calendar.t", tool("t", z.object({})), true))
      .toBe("/** A tool */\n/** Requires approval. */\nt(input: { [key: string]: unknown }): Promise<unknown>;");
    expect(renderToolDeclaration("calendar.t", tool("t", z.object({})), false)).not.toContain("approval");
  });

  it("wraps a namespace's tools in one declare const", () => {
    const tools = [tool("listEvents", z.object({})), tool("createEvent", z.object({}))];
    const out = renderNamespaceDeclaration("calendar", tools, new Set(["calendar.createEvent"]));
    expect(out).toBe([
      "declare const calendar: {",
      "  /** A tool */",
      "  listEvents(input: { [key: string]: unknown }): Promise<unknown>;",
      "  /** A tool */",
      "  /** Requires approval. */",
      "  createEvent(input: { [key: string]: unknown }): Promise<unknown>;",
      "};",
    ].join("\n"));
  });

  it("describes the search and describe workflow and lists namespaces with counts, without declarations", () => {
    const tools = { calendar: [tool("listEvents", z.object({ from: z.string() })), tool("createEvent", z.object({}))], mail: [tool("sendEmail", z.object({}))] };
    const text = runCodeDescription(tools, new Set());
    expect(text).toContain('const { results } = await codemode.search("list events"); return await codemode.describe(results[0].path);');
    expect(text).toContain("same script");
    expect(text).toContain("Never guess a function");
    expect(text).toContain("- `calendar` (2 tools)");
    expect(text).toContain("- `mail` (1 tool)");
    expect(text).toMatch(/Date\.now\(\)/);
    expect(text).toMatch(/Math\.random\(\)/);
    expect(text).not.toContain("(input:");
    expect(text).not.toContain("## Pinned tools");
  });

  it("puts pinned declarations under Pinned tools and says they need no search", () => {
    const sendEmail = tool("sendEmail", z.object({ to: z.string() }), "Send an email");
    const tools = { calendar: [tool("listEvents", z.object({}))], mail: [sendEmail] };
    const text = runCodeDescription(tools, new Set(["mail.sendEmail"]), ["mail.sendEmail"]);
    const pinned = text.slice(text.indexOf("## Pinned tools"));
    expect(text).toContain("## Pinned tools");
    expect(pinned).toContain(renderToolDeclaration("mail.sendEmail", sendEmail, true));
    expect(text.match(/\(input:/g)).toHaveLength(1);
    expect(text).toMatch(/[Pp]inned tools .*need no search/);
  });
});
