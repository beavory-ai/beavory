import { describe, expect, it } from "vitest";
import { z } from "zod";
import { parseData, parseDataAsync } from "../../src/helpers/schema-data.js";

describe("schema-data", () => {
  it("returns the parsed output", () => {
    expect(parseData(z.object({ n: z.number().default(1) }), {}, "context")).toEqual({ n: 1 });
  });
  it("names paths, never values", () => {
    let error: any;
    try {
      parseData(z.object({ token: z.string() }), { token: 42 }, "context");
    } catch (e) {
      error = e;
    }
    expect(error).toMatchObject({ code: "InvalidData", details: { target: "context", issues: ["token: expected string"] } });
    expect(JSON.stringify(error)).not.toContain('"42"');
    expect(error.message).not.toContain("42");
  });
  it("hides record keys", () => {
    expect(() => parseData(z.record(z.string(), z.number()), { secretKey: "x" }, "context")).toThrow(
      expect.objectContaining({ details: expect.objectContaining({ issues: ["*: expected number"] }) }),
    );
  });
  it("rejects a non-JSON output with a fixed issue", () => {
    let error: any;
    try {
      parseData(z.date(), new Date(), "context");
    } catch (e) {
      error = e;
    }
    expect(error).toMatchObject({
      code: "InvalidData",
      message: "context does not match its schema: value: expected JSON data",
      details: { target: "context", issues: ["value: expected JSON data"] },
    });
    expect(error.cause).toBeUndefined();
  });
  it("passes extra details", () => {
    expect(() => parseData(z.string(), 1, "context", { tool: "lookup" })).toThrow(
      expect.objectContaining({ details: expect.objectContaining({ tool: "lookup" }) }),
    );
  });
  it("parses async refinements", async () => {
    await expect(parseDataAsync(z.string().refine(async (s) => s === "ok"), "no", "toolOutput")).rejects.toMatchObject({
      code: "InvalidData",
    });
  });
});
