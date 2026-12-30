import { expect, it } from "vitest";
import { END, Graph, last } from "@beavory/graph";
import { z } from "zod";
import { drawGraph, NODE_HEIGHT, NODE_WIDTH, passNodes, sizeOf, wayAside, type GraphDrawing } from "../src/lib/graph-layout";

const nothing = () => ({});
it("draws what the server says of a graph: names of any kind, joins, routes and circles", () => {
  const graph = new Graph({ id: "g", state: { n: last(z.number().optional()) } })
    .node("write", nothing).node('ask "legal"', nothing).node("brand", nothing).node("publish", nothing).node("check", nothing)
    .start("write").edge("write", 'ask "legal"').edge("write", "brand").edge(['ask "legal"', "brand"], "publish")
    .edge("publish", "check").edge("check", () => END, ["write", END]);
  const { points, lines } = drawGraph(graph.describe()), at = (name: string) => points.find(point => point.name === name)!;
  expect(points.filter(({ kind }) => kind === "node").map(({ name }) => name).sort()).toEqual(['ask "legal"', "brand", "check", "publish", "write"]);
  expect(points.filter(({ kind }) => kind === "join")).toHaveLength(1);
  expect(lines).toHaveLength(10);
  // The ways that code chooses between leave from one point after the node.
  const route = points.find(({ kind }) => kind === "route")!;
  expect(points.filter(({ kind }) => kind === "route")).toHaveLength(1);
  expect(lines.filter(({ to }) => to === route.id)).toMatchObject([{ from: at("check").id, maybe: false }]);
  expect(lines.filter(({ maybe }) => maybe).every(({ from }) => from === route.id)).toBe(true);
  expect(route.y).toBeGreaterThan(at("check").y);
  expect(lines.filter(({ maybe }) => maybe).map(({ to }) => to)).toEqual([at("write").id, "__end__"]);
  expect(lines.filter(({ aside }) => aside).map(({ to }) => to)).toEqual([at("write").id]);
  // Top to bottom, although a line leads back.
  expect(at("write").y).toBeLessThan(at("brand").y);
  expect(at("brand").y).toBe(at('ask "legal"').y);
  expect(at("brand").x).not.toBe(at('ask "legal"').x);
  expect(at("brand").y).toBeLessThan(at("publish").y);
  expect(Math.max(...points.map(({ y }) => y))).toBe(points.find(({ kind }) => kind === "end")!.y);
});
it("knows a node that repeats itself", () => {
  const graph = new Graph({ id: "g", state: {} }).node("try", nothing).start("try").edge("try", () => END, ["try", END]);
  expect(drawGraph(graph.describe()).lines.filter(({ aside }) => aside)).toMatchObject([{ maybe: true }]);
});
it("makes room for a node that grew", () => {
  const graph = new Graph({ id: "g", state: {} }).node("a", nothing).node("b", nothing).start("a").edge("a", "b").edge("b", END).describe();
  const place = (heights?: Record<string, number>) => { const { points } = drawGraph(graph, heights); return points.find(({ name }) => name === "b")!.y; };
  const a = drawGraph(graph).points.find(({ name }) => name === "a")!.id;
  expect(place({ [a]: 144 }) - place()).toBe(100);
});
it("still shows the nodes when it cannot read the lines", () => {
  expect(drawGraph({ nodes: ["a"], mermaid: "something else" })).toMatchObject({ points: expect.arrayContaining([expect.objectContaining({ kind: "node", name: "a" })]), lines: [] });
});

/** The lines drawn beside the nodes, each with the nodes that it runs behind. */
const hidden = ({ points, lines }: GraphDrawing) => {
  const boxes = new Map(points.map(({ id, kind, x, y }) => [id, { left: x, top: y, right: x + (kind === "node" ? NODE_WIDTH : sizeOf(kind)), bottom: y + (kind === "node" ? NODE_HEIGHT : sizeOf(kind)) }]));
  return lines.filter(({ aside }) => aside).map((line, index) => {
    const from = boxes.get(line.from)!, to = boxes.get(line.to)!;
    const way = wayAside({ x: from.right, y: from.top + 30 }, { x: to.right, y: to.top + 10 }, passNodes(line, boxes, index));
    return [...boxes].filter(([, box]) => way.some((end, at) => at > 0 && Math.max(end.x, way[at - 1]!.x) > box.left && Math.min(end.x, way[at - 1]!.x) < box.right
      && Math.max(end.y, way[at - 1]!.y) > box.top && Math.min(end.y, way[at - 1]!.y) < box.bottom)).map(([id]) => id);
  });
};
it("leads a line that skips a node around it", () => {
  const graph = new Graph({ id: "g", state: {} }).node("a", nothing).node("b", nothing).start("a").edge("a", () => END, ["b", END]).edge("b", END);
  const drawing = drawGraph(graph.describe());
  expect(drawing.lines.filter(({ aside }) => aside)).toMatchObject([{ to: "__end__", maybe: true }]);
  expect(hidden(drawing)).toEqual([[]]);
});
it("leads the lines back from nodes beside each other around their neighbours", () => {
  const graph = new Graph({ id: "g", state: {} }).node("write", nothing).node("legal", nothing).node("brand", nothing).start("write").edge("write", "legal").edge("write", "brand");
  for (const name of ["legal", "brand"] as const) graph.edge(name, () => END, ["write", name, END]);
  const drawing = drawGraph(graph.describe());
  expect(drawing.lines.filter(({ aside }) => aside)).toHaveLength(4);
  expect(hidden(drawing)).toEqual([[], [], [], []]);
});
