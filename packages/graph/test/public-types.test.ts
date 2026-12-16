import { expect, it } from "vitest";
import { append, defineNodeInterruption, END, Graph, last, type GraphCheckpoint } from "../src/index.js";

interface Finding { readonly rule: string }

if (false) {
  const graph = new Graph({ id: "types", state: { findings: append<Finding>(), team: last<string>() } })
    .node("a", (state) => {
      const findings: Finding[] = state.findings;
      void findings;
      return { findings: { rule: "pii" } };
    })
    .node("b", () => ({ team: "tech" }));
  // @ts-expect-error unknown node names are rejected when wiring
  graph.edge("typo", END);
  // @ts-expect-error a route may only return a declared target
  graph.edge("a", () => "b", ["a"]);
  graph.edge("a", (state) => (state.team ? "b" : END), ["b", END]);
  void (async () => {
    for await (const event of graph.stream({}))
      if (event.type === "node.end" && event.update.findings !== undefined) {
        // @ts-expect-error an append update may be a single item, not always an array
        event.update.findings.map((finding) => finding.rule);
      }
  });
  // @ts-expect-error a node may only write declared state fields
  graph.node("c", () => ({ notAField: 1 }));
  const response = { jsonSchema: { type: "boolean" }, parse: (value: unknown) => value as boolean };
  graph.interruption(defineNodeInterruption({ id: "ok", version: 1, response, resolve: (answer: boolean) => ({ team: answer ? "a" : "b" }) }));
  // @ts-expect-error an interruption's resolve must return an update of this graph's state
  graph.interruption(defineNodeInterruption({ id: "bad", version: 1, response, resolve: (answer: boolean) => ({ team: answer }) }));
  // @ts-expect-error an interruption's resolve may only write declared state fields
  graph.interruption(defineNodeInterruption({ id: "field", version: 1, response, resolve: () => ({ notAField: 1 }) }));
  // @ts-expect-error a checkpoint's version is the engine's checkpoint version
  const checkpoint: GraphCheckpoint["version"] = 2;
  void checkpoint;
}

it("type checks the public builder", () => expect(true).toBe(true));
