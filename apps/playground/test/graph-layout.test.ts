import { expect, it } from "vitest";
import { END, Graph, last } from "@beavory/graph";
import { z } from "zod";
import { drawGraph } from "../src/lib/graph-layout";

const nothing = () => ({});
it("draws what the server says of a graph: names of any kind, joins, routes and circles", () => {
  const graph = new Graph({ id: "g", state: { n: last(z.number().optional()) } })
    .node("write", nothing).node('ask "legal"', nothing).node("brand", nothing).node("publish", nothing).node("check", nothing)
    .start("write").edge("write", 'ask "legal"').edge("write", "brand").edge(['ask "legal"', "brand"], "publish")
    .edge("publish", "check").edge("check", () => END, ["write", END]);
  const { points, lines } = drawGraph(graph.describe()), at = (name: string) => points.find(point => point.name === name)!;
  expect(points.filter(({ kind }) => kind === "node").map(({ name }) => name).sort()).toEqual(['ask "legal"', "brand", "check", "publish", "write"]);
  expect(points.filter(({ kind }) => kind === "join")).toHaveLength(1);
  expect(lines).toHaveLength(9);
  expect(lines.filter(({ maybe }) => maybe).map(({ to }) => to)).toEqual([at("write").id, "__end__"]);
  // Top to bottom, although a line leads back.
  expect(at("write").y).toBeLessThan(at("brand").y);
  expect(at("brand").y).toBe(at('ask "legal"').y);
  expect(at("brand").x).not.toBe(at('ask "legal"').x);
  expect(at("brand").y).toBeLessThan(at("publish").y);
  expect(Math.max(...points.map(({ y }) => y))).toBe(points.find(({ kind }) => kind === "end")!.y);
});
it("still shows the nodes when it cannot read the lines", () => {
  expect(drawGraph({ nodes: ["a"], mermaid: "something else" })).toMatchObject({ points: expect.arrayContaining([expect.objectContaining({ kind: "node", name: "a" })]), lines: [] });
});
