import { createTool } from "@tessar/core";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { renderDeclarations, runCodeDescription } from "../src/declarations.js";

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

  it("describes how to write scripts", () => {
    const tools = [tool("t", z.object({}))];
    const text = runCodeDescription(tools);
    expect(text).toContain(renderDeclarations(tools));
    expect(text).toContain("codemode.");
    expect(text).toContain("return");
    expect(text).toMatch(/Date\.now\(\)/);
    expect(text).toMatch(/Math\.random\(\)/);
  });
});
