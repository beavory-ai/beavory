import { z } from "zod";
import { describe, expect, it } from "vitest";
import { defineNodeInterruption, END, Graph, last } from "../src/index.js";

const invalid = expect.objectContaining({ code: "GraphInvalid" });
const shape = () => ({ v: last<number>() });
const noop = () => ({});
const approval = defineNodeInterruption({
  id: "approve",
  version: 1,
  responseSchema: z.boolean(),
  resolve: (ok: boolean) => ({ v: ok ? 1 : 0 }),
});

describe("Graph definition", () => {
  it("describe returns what a playground needs", () => {
    const inputSchema = z.object({ v: z.number().optional() });
    const graph = new Graph({ id: "g", state: shape(), inputSchema })
      .node("a", noop).node("b", noop).edge("a", "b").edge("b", END).start("a").interruption(approval);
    const description = graph.describe();
    expect(description).toEqual({
      id: "g", nodes: ["a", "b"], mermaid: graph.toMermaid(), inputJsonSchema: z.toJSONSchema(inputSchema, { io: "input" }),
      interruptions: [{ id: "approve", version: 1, responseJsonSchema: z.toJSONSchema(z.boolean(), { io: "input" }) }],
    });
    expect(description.inputJsonSchema).toMatchObject({ type: "object", properties: { v: { type: "number" } } });
    expect(description.interruptions[0]!.responseJsonSchema).toMatchObject({ type: "boolean" });
    expect(Object.isFrozen(description.inputJsonSchema)).toBe(true);
    expect(new Graph({ id: "h", state: shape() }).describe().inputJsonSchema).toBeNull();
  });

  it("rejects duplicate node names", () => {
    expect(() => new Graph({ id: "g", state: shape() }).node("a", noop).node("a" as never, noop)).toThrow(invalid);
  });

  it("rejects reserved node names", () => {
    expect(() => new Graph({ id: "g", state: shape() }).node(END, noop)).toThrow(invalid);
    expect(() => new Graph({ id: "g", state: shape() }).node("__start__", noop)).toThrow(invalid);
  });

  it("rejects a join with one source", () => {
    const graph = new Graph({ id: "g", state: shape() }).node("a", noop).node("b", noop);
    expect(() => graph.edge(["a"], "b")).toThrow(invalid);
  });

  it("rejects an edge from an unknown node", () => {
    const graph = new Graph({ id: "g", state: shape() }).node("a", noop);
    expect(() => graph.edge("ghost" as never, END)).toThrow(invalid);
    expect(() => graph.edge(["a", "ghost"] as never, "a")).toThrow(invalid);
  });

  it("rejects the same interruption id and version twice", () => {
    const graph = new Graph({ id: "g", state: shape() }).interruption(approval);
    expect(() => graph.interruption(approval)).toThrow(invalid);
  });

  it("requires a graph id and a valid interruption version", () => {
    expect(() => new Graph({ id: " ", state: shape() })).toThrow();
    expect(() => defineNodeInterruption({ ...approval, version: 0 })).toThrow();
  });

  it("rejects schemas JSON Schema cannot represent when defined", () => {
    const configuration = expect.objectContaining({ code: "InvalidConfiguration" });
    expect(() => new Graph({ id: "g", state: shape(), inputSchema: z.object({ at: z.date() }) as never })).toThrow(configuration);
    expect(() => defineNodeInterruption({ id: "dated", version: 1, responseSchema: z.date(), resolve: () => ({}) })).toThrow(configuration);
  });
});

describe("Graph validation", () => {
  it("requires a start", () => {
    const graph = new Graph({ id: "g", state: shape() }).node("a", noop).edge("a", END);
    expect(() => graph.validate()).toThrow(invalid);
  });

  it("requires an outgoing edge for every node", () => {
    const graph = new Graph({ id: "g", state: shape() }).node("a", noop).node("b", noop).edge("a", "b").start("a");
    expect(() => graph.validate()).toThrow(invalid);
  });

  it("rejects edge targets that name unknown nodes", () => {
    const graph = new Graph({ id: "g", state: shape() }).node("a", noop).edge("a", "ghost" as never).start("a");
    expect(() => graph.validate()).toThrow(invalid);
  });

  it("accepts a complete graph", () => {
    const graph = new Graph({ id: "g", state: shape() }).node("a", noop).edge("a", END).start("a");
    expect(() => graph.validate()).not.toThrow();
  });
});

describe("parseInput", () => {
  it("wraps input definition failures", () => {
    const cause = new Error("bad");
    const graph = new Graph({
      id: "g",
      state: shape(),
      inputSchema: z.object({ v: z.number() }).transform(() => { throw cause; }),
    });
    expect(() => graph.parseInput({ v: 1 })).toThrow(expect.objectContaining({ code: "GraphInvalidInput", cause }));
  });

  it("parses input with inputSchema and rejects input it does not satisfy", async () => {
    const graph = new Graph({ id: "g", state: { topic: last<string>() }, inputSchema: z.object({ topic: z.string().min(3) }) })
      .node("a", noop).edge("a", END).start("a");
    await expect(graph.run({ topic: "x" })).rejects.toMatchObject({ code: "GraphInvalidInput" });
    expect(await graph.run({ topic: "tessar" })).toMatchObject({ status: "completed", state: { topic: "tessar" } });
  });

  it("rejects unknown keys without an input definition", () => {
    const graph = new Graph({ id: "g", state: shape() });
    expect(() => graph.parseInput({ z: 1 })).toThrow(expect.objectContaining({ code: "GraphInvalidInput" }));
    expect(graph.parseInput({ v: 2 })).toEqual({ v: 2 });
  });
});

describe("toMermaid", () => {
  it("draws plain, conditional, join, start and end edges", () => {
    const graph = new Graph({ id: "g", state: shape() })
      .node("a", noop).node("b", noop).node("c", noop).node("d", noop)
      .edge("a", () => "b", ["b", END])
      .edge(["b", "c"], "d")
      .edge("d", END)
      .start(["a", "c"]);
    const text = graph.toMermaid();
    expect(text.startsWith("flowchart TD")).toBe(true);
    for (const line of ["__start__ --> a", "__start__ --> c", "a -.-> b", "a -.-> __end__",
      "b --> join_0", "c --> join_0", "join_0 --> d", "d --> __end__"])
      expect(text).toContain(line);
  });

  it("gives every node and junction its own id, even when names look like generated ids", () => {
    const graph = new Graph({ id: "g", state: shape() })
      .node("join_0", noop).node("a b", noop).node("node_1", noop).node("end", noop)
      .edge(["join_0", "a b"], "node_1").edge("node_1", "end").edge("end", END).start(["join_0", "a b"]);
    const lines = graph.toMermaid().split("\n").slice(1);
    const declared = lines.map((line) => line.trim().match(/^([^\s([]+)[[(]/)?.[1]).filter(Boolean);
    expect(declared).toHaveLength(4 + 1 + 2);
    expect(new Set(declared).size).toBe(declared.length);
    // "end" is a Mermaid keyword and breaks the flowchart when used as an id.
    expect(declared).not.toContain("end");
    expect(lines.find((line) => line.endsWith('["end"]'))).toMatch(/^  \S+\["end"\]$/);
  });
});
