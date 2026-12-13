import { expect, it } from "vitest";
import { append, END, Graph, last } from "../src/index.js";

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
}

it("type checks the public builder", () => expect(true).toBe(true));
