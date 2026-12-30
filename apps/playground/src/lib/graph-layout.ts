import type { GraphInfo } from "@beavory/client";

/** `route`: where the code chooses between the ways that leave it. */
export interface GraphPoint { id: string; kind: "start" | "end" | "join" | "route" | "node"; name: string; x: number; y: number }
/** `maybe`: a route in the code decides whether the run goes this way. `back`: it leads to a node that ran before. */
export interface GraphLine { id: string; from: string; to: string; maybe: boolean; back: boolean }
export interface GraphDrawing { points: GraphPoint[]; lines: GraphLine[] }

export const NODE_WIDTH = 288, NODE_HEIGHT = 44;
/** Of the points that are not nodes. */
export const sizeOf = (kind: GraphPoint["kind"]): number => kind === "join" ? 28 : kind === "route" ? 40 : 48;
const ACROSS = NODE_WIDTH + 40, GAP = 44;
const START = "__start__", END = "__end__";
const NODE_LINE = /^ {2}(\S+)\["/, JOIN_LINE = /^ {2}(\S+)\(\( \)\)$/, EDGE_LINE = /^ {2}(\S+) (-->|-\.->) (\S+)$/;

/**
 * Where each node of a graph goes, from top to bottom in the order they can run. The server describes the lines only as
 * the Mermaid text of `Graph.toMermaid()`, which declares the nodes in the order of `nodes`. `heights` has the points,
 * by id, that are not as tall as a node with only its name.
 */
export function drawGraph({ nodes, mermaid }: Pick<GraphInfo, "nodes" | "mermaid">, heights: Readonly<Record<string, number>> = {}): GraphDrawing {
  const text = mermaid.split("\n"), names = new Map<string, string>(), joins = new Set<string>(), lines: GraphLine[] = [];
  for (const line of text) {
    const node = NODE_LINE.exec(line)?.[1], join = JOIN_LINE.exec(line)?.[1], edge = EDGE_LINE.exec(line);
    if (node !== undefined && names.size < nodes.length) names.set(node, nodes[names.size]!);
    else if (join !== undefined) joins.add(join);
    else if (edge) lines.push({ id: `${lines.length}`, from: edge[1]!, to: edge[3]!, maybe: edge[2] !== "-->", back: false });
  }
  // Text this page cannot read must not hide a node.
  for (const name of nodes.slice(names.size)) names.set("node " + name, name);
  const own = [START, ...names.keys(), ...joins, END], known = new Set(own), found = lines.filter(({ from, to }) => known.has(from) && known.has(to));
  const routes = new Map([...new Set(found.filter(({ maybe }) => maybe).map(({ from }) => from))].map(from => [from, "route " + from])), routeIds = new Set(routes.values());
  const ids = [...own, ...routeIds], drawn = [
    ...found.map(line => line.maybe ? { ...line, from: routes.get(line.from)! } : line),
    ...[...routes].map(([from, to]): GraphLine => ({ id: to, from, to, maybe: false, back: false })),
  ], columns = columnsOf(ids, drawn);
  const kindOf = (id: string) => id === START ? "start" : id === END ? "end" : joins.has(id) ? "join" : routeIds.has(id) ? "route" : "node";
  const heightOf = (id: string) => kindOf(id) === "node" ? heights[id] ?? NODE_HEIGHT : sizeOf(kindOf(id));
  const placed = new Map<string, number>(), points: GraphPoint[] = [];
  let top = 0;
  for (let column = 0; column <= Math.max(...columns.values()); column++) {
    // Beside what leads there, so that fewer lines cross.
    const beside = (id: string) => { const rows = drawn.filter(({ from, to }) => to === id && placed.has(from)).map(({ from }) => placed.get(from)!); return rows.length ? rows.reduce((sum, row) => sum + row, 0) / rows.length : 0; };
    const here = ids.filter(id => columns.get(id) === column).map(id => ({ id, row: beside(id) })).sort((a, b) => a.row - b.row);
    const tallest = Math.max(0, ...here.map(({ id }) => heightOf(id)));
    here.forEach(({ id }, index) => {
      const row = index - (here.length - 1) / 2, kind = kindOf(id), width = kind === "node" ? NODE_WIDTH : sizeOf(kind);
      placed.set(id, row);
      points.push({ id, kind, name: names.get(id) ?? "", x: row * ACROSS - width / 2, y: kind === "node" ? top : top + (tallest - sizeOf(kind)) / 2 });
    });
    top += tallest + GAP;
  }
  return { points, lines: drawn.map(line => ({ ...line, back: columns.get(line.to)! <= columns.get(line.from)! })) };
}

/** The longest way to each node from the start; a line that closes a circle does not count. */
function columnsOf(ids: readonly string[], lines: readonly GraphLine[]): Map<string, number> {
  const open = new Set<string>(), seen = new Set<string>(), order: string[] = [], back = new Set<GraphLine>();
  const visit = (id: string) => {
    open.add(id); seen.add(id);
    for (const line of lines) if (line.from === id) { if (open.has(line.to)) back.add(line); else if (!seen.has(line.to)) visit(line.to); }
    open.delete(id); order.unshift(id);
  };
  for (const id of ids) if (!seen.has(id)) visit(id);
  const columns = new Map(ids.map(id => [id, 0]));
  for (const id of order) for (const line of lines) if (line.from === id && !back.has(line)) columns.set(line.to, Math.max(columns.get(line.to)!, columns.get(id)! + 1));
  // The end is last, even where a short way leads to it.
  columns.set(END, Math.max(columns.get(END)!, ...ids.filter(id => id !== END).map(id => columns.get(id)! + 1)));
  return columns;
}
