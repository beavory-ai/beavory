import { z } from "zod";
import { describe, expect, it } from "vitest";
import { defineNodeInterruption, END, Graph, last } from "../src/index.js";

const invalid = expect.objectContaining({ code: "GraphInvalid" });
const shape = () => ({ v: last(z.number().optional()) });
const noop = () => ({});
const approval = defineNodeInterruption({
  id: "approve",
  version: 1,
  responseSchema: z.boolean(),
  resolve: (ok: boolean) => ({ v: ok ? 1 : 0 }),
});

describe("Graph definition", () => {
  it("describe returns what a playground needs", () => {
    const graph = new Graph({ id: "g", state: shape() })
      .node("a", noop).node("b", noop).edge("a", "b").edge("b", END).start("a").interruption(approval);
    const description = graph.describe();
    expect(description).toEqual({
      id: "g", nodes: ["a", "b"], mermaid: graph.toMermaid(), inputJsonSchema: z.toJSONSchema(z.strictObject({ v: z.number().optional() }), { io: "input" }), contextJsonSchema: null,
      interruptions: [{ id: "approve", version: 1, payloadJsonSchema: null, responseJsonSchema: z.toJSONSchema(z.boolean(), { io: "input" }) }],
    });
    expect(description.inputJsonSchema).toMatchObject({ type: "object", properties: { v: { type: "number" } } });
    expect(description.interruptions[0]!.responseJsonSchema).toMatchObject({ type: "boolean" });
    expect(Object.isFrozen(description.inputJsonSchema)).toBe(true);
  });

  it("describe carries each interruption's payloadJsonSchema", () => {
    const payloadSchema = z.object({ amount: z.number(), note: z.string().default("") });
    const withPayload = defineNodeInterruption({ id: "pay", version: 1, payloadSchema, responseSchema: z.boolean(), resolve: () => ({}) });
    const { interruptions } = new Graph({ id: "g", state: shape() }).interruption(withPayload).describe();
    expect(interruptions).toEqual([{ id: "pay", version: 1, payloadJsonSchema: z.toJSONSchema(payloadSchema, { io: "input" }), responseJsonSchema: withPayload.responseJsonSchema }]);
    expect(withPayload.payloadJsonSchema).toMatchObject({ type: "object", required: ["amount"] });
    expect(approval.payloadJsonSchema).toBeNull();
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
    expect(() => new Graph({ id: "g", state: { at: last(z.date()) } })).toThrow(configuration);
    expect(() => defineNodeInterruption({ id: "dated", version: 1, responseSchema: z.date(), resolve: () => ({}) })).toThrow(configuration);
  });
});

describe("Graph validation", () => {
  it("requires a start", () => {
    const graph = new Graph({ id: "g", state: shape() }).node("a", noop).edge("a", END);
    expect(() => graph.stream({})).toThrow(invalid);
  });

  it("requires an outgoing edge for every node", () => {
    const graph = new Graph({ id: "g", state: shape() }).node("a", noop).node("b", noop).edge("a", "b").start("a");
    expect(() => graph.stream({})).toThrow(invalid);
  });

  it("rejects edge targets that name unknown nodes", () => {
    const graph = new Graph({ id: "g", state: shape() }).node("a", noop).edge("a", "ghost" as never).start("a");
    expect(() => graph.stream({})).toThrow(invalid);
  });

  it("accepts a complete graph", async () => {
    const graph = new Graph({ id: "g", state: shape() }).node("a", noop).edge("a", END).start("a");
    expect(await graph.run({})).toMatchObject({ status: "completed" });
  });
});

describe("run input", () => {
  it("parses input with the field schemas and rejects input they do not satisfy", async () => {
    const graph = new Graph({ id: "g", state: { topic: last(z.string().min(3)) } })
      .node("a", noop).edge("a", END).start("a");
    await expect(graph.run({ topic: "x" })).rejects.toMatchObject({ code: "InvalidData", details: { target: "input", issues: ["topic: too_small"] } });
    expect(await graph.run({ topic: "beavory" })).toMatchObject({ status: "completed", state: { topic: "beavory" } });
  });

  it("rejects unknown keys and starts from the parsed input", async () => {
    const graph = new Graph({ id: "g", state: shape() }).node("a", noop).edge("a", END).start("a");
    expect(() => graph.stream({ z: 1 } as never)).toThrow(expect.objectContaining({ code: "InvalidData" }));
    expect((await graph.run({ v: 2 })).state).toEqual({ v: 2 });
  });
});

describe("node progress", () => {
  const progressOf = async (events: AsyncIterable<{ type: string; progress?: unknown }>) => {
    const values: unknown[] = [];
    for await (const event of events) if (event.type === "node.progress") values.push(event.progress);
    return values;
  };

  it("is parsed by the node's progressSchema and the event carries the output", async () => {
    const graph = new Graph({ id: "g", state: shape() })
      .node("a", (_s, ctx) => { ctx.progress({ pct: 50 }); }, { progressSchema: z.object({ pct: z.number(), stage: z.string().default("run") }) })
      .edge("a", END).start("a");
    expect(await progressOf(graph.stream({}))).toEqual([{ pct: 50, stage: "run" }]);
  });

  it("an uncaught bad value fails the run with InvalidData once the node settles, and aborts its siblings", async () => {
    let settled = false;
    let siblingAborted = false;
    const graph = new Graph({ id: "g", state: shape() })
      .node("a", async (_s, ctx) => {
        try { ctx.progress({ pct: "half" } as never); }
        finally { await new Promise((resolve) => setTimeout(resolve, 30)); settled = true; }
      }, { progressSchema: z.object({ pct: z.number() }) })
      .node("b", (_s, ctx) => new Promise<never>((_resolve, reject) => {
        ctx.signal.addEventListener("abort", () => { siblingAborted = true; reject(new Error("aborted")); }, { once: true });
      }))
      .edge("a", END).edge("b", END).start(["a", "b"]);
    expect(await graph.run({})).toMatchObject({ status: "failed", error: { code: "InvalidData", details: { target: "progress", node: "a", issues: ["pct: expected number"] } } });
    expect(settled).toBe(true);
    expect(siblingAborted).toBe(true);
  });

  it("a node that catches a bad value continues and completes", async () => {
    const graph = new Graph({ id: "g", state: shape() })
      .node("a", (_s, ctx) => { try { ctx.progress({ pct: "half" } as never); } catch { /* reported to the node only */ } return { v: 1 }; }, { progressSchema: z.object({ pct: z.number() }) })
      .edge("a", END).start("a");
    expect(await graph.run({})).toMatchObject({ status: "completed", state: { v: 1 } });
  });

  it("without a progressSchema takes any JSON and rejects anything else", async () => {
    const json = new Graph({ id: "g", state: shape() }).node("a", (_s, ctx) => { ctx.progress(["x", 1]); }).edge("a", END).start("a");
    expect(await progressOf(json.stream({}))).toEqual([["x", 1]]);
    const bad = new Graph({ id: "g", state: shape() }).node("a", (_s, ctx) => { ctx.progress({ n: 1n } as never); }).edge("a", END).start("a");
    expect(await bad.run({})).toMatchObject({ status: "failed", error: { code: "InvalidData", details: { target: "progress", node: "a" } } });
  });

  it("rejects a progressSchema that is not a Zod schema", () => {
    expect(() => new Graph({ id: "g", state: shape() }).node("a", noop, { progressSchema: {} as never }))
      .toThrow(expect.objectContaining({ code: "InvalidConfiguration" }));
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
