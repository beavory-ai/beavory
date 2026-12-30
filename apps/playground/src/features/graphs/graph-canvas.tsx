import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Background, BaseEdge, Controls, Handle, MarkerType, Position, ReactFlow, useViewportStore, type Edge, type EdgeProps, type Node, type NodeChangeset, type NodeProps, type ReactFlowInstance, type XYPosition } from "@xyflow/react";
import "@xyflow/react/dist/base.css";
import type { GraphInfo } from "@beavory/client";
import { ArrowRightIcon, SplitIcon } from "lucide-react";
import { isBad, KindIcon, StatusIcon } from "@/components/marks";
import { duration, tokens } from "@/lib/format";
import { drawGraph, NODE_HEIGHT, NODE_WIDTH, sizeOf, type GraphLine } from "@/lib/graph-layout";
import type { NodeStatus } from "@/lib/graph-progress";
import type { TraceItem } from "@/lib/trace-tree";

const STATUS_TEXT: Readonly<Record<NodeStatus, string>> = { running: "running", done: "done", waiting: "waiting for a person", failed: "failed" };
const BORDERS: Readonly<Record<NodeStatus, string>> = { running: "border-kind-tool", done: "border-success/60", waiting: "border-warning", failed: "border-destructive" };
const NODE_TYPES = { step: StepNode, dot: DotNode }, EDGE_TYPES = { back: BackLine };
/** The handles of lines that lead back, on the right side of a node. */
const BACK = "back";
/** How far such lines stay from the nodes they pass, and from each other. */
const BACK_DISTANCE = 28, BACK_GAP = 14, BACK_CORNER = 8;
const FIT = { padding: "8%", maxZoom: 1 } as const;
/** Below this, nobody can read a question in a drawing that is shown whole. */
const READABLE_ZOOM = 0.6;
/** Of one agent; its details have all. */
const MAX_CALLS = 6;
/** React Flow would follow the device, whatever theme was chosen. */
const PAGE_COLORS = { colorScheme: "inherit" };
const NO_WATERMARK = { hideAttribution: true };

/** What the drawing says of a node: how often it ran, and the last time it did. */
export interface DrawnNode { status: NodeStatus | null; times: number; last: TraceItem | null; question: React.ReactNode }
type StepData = DrawnNode & { name: string; picked: string | null; onPick: (id: string) => void };
type DotData = { kind: "start" | "end" | "join" | "route" };
interface Props {
  graph: Pick<GraphInfo, "nodes" | "mermaid">;
  nodes: ReadonlyMap<string, DrawnNode>;
  /** The id of the step that is open. */
  picked: string | null;
  onPick: (id: string | null) => void;
}

export function GraphCanvas({ graph, nodes: drawn, picked, onPick }: Props) {
  const [heights, setHeights] = useState<Readonly<Record<string, number>>>({});
  // As text: a graph that was read again is another object.
  const drawing = useMemo(() => drawGraph(graph, heights), [graph.mermaid, heights]);
  /** How far the user dragged a node, so that it still makes room when others grow. */
  const [moved, setMoved] = useState<Readonly<Record<string, XYPosition>>>({});
  const [width, setWidth] = useState(0), flow = useRef<ReactFlowInstance | null>(null), touched = useRef(false);
  const asking = drawing.points.filter(({ name }) => drawn.get(name)?.status === "waiting").map(({ id }) => ({ id })), asks = asking.length > 0;
  const fit = async () => {
    const { current } = flow;
    await current?.fitView(FIT);
    if (current && asks && current.getZoom() < READABLE_ZOOM) await current.fitView({ ...FIT, nodes: asking });
  };
  // A question is brought into view, even in a drawing that the user moved.
  useEffect(() => { if (asks) touched.current = false; }, [asks]);
  // The drawing grows with the run and shares its room with the details, and stays in view until the user moves it.
  useEffect(() => { if (touched.current) return; const frame = requestAnimationFrame(() => void fit()); return () => cancelAnimationFrame(frame); }, [drawing, asks, width]);
  const onNodesChange = useCallback((changes: NodeChangeset) => {
    const places: [string, XYPosition][] = [], sizes: [string, number][] = [];
    for (const { id, kind, x, y } of drawing.points) for (const change of changes.getForNode(id)) {
      if (change.type === "position" && change.position) places.push([id, { x: change.position.x - x, y: change.position.y - y }]);
      if (change.type === "dimensions" && change.dimensions && kind === "node") sizes.push([id, change.dimensions.height]);
    }
    if (places.length) { touched.current = true; setMoved(now => ({ ...now, ...Object.fromEntries(places) })); }
    if (sizes.length) setHeights(now => sizes.every(([id, height]) => now[id] === height) ? now : { ...now, ...Object.fromEntries(sizes) });
  }, [drawing]);
  const nodes = useMemo(() => drawing.points.map(({ id, kind, name, x, y }): Node => {
    const position = { x: x + (moved[id]?.x ?? 0), y: y + (moved[id]?.y ?? 0) };
    if (kind !== "node") return { id, position, type: "dot", data: { kind }, width: sizeOf(kind), height: sizeOf(kind) };
    const data = { status: null, times: 0, last: null, question: null, ...drawn.get(name), name, picked, onPick } satisfies StepData;
    return { id, position, type: "step", data, width: NODE_WIDTH, measured: { width: NODE_WIDTH, height: heights[id] ?? NODE_HEIGHT } };
  }), [drawing, heights, moved, drawn, picked, onPick]);
  const edges = useMemo(() => {
    const places = new Map(drawing.points.map(({ id, kind, x, y }) => [id, { top: y + (moved[id]?.y ?? 0), right: x + (moved[id]?.x ?? 0) + (kind === "node" ? NODE_WIDTH : sizeOf(kind)) }]));
    const backs = drawing.lines.filter(({ back }) => back);
    /** Right of every node between its two ends, so that it is not behind one. */
    const sideOf = (line: GraphLine) => {
      const ends = [places.get(line.from)!, places.get(line.to)!], first = Math.min(...ends.map(({ top }) => top)), last = Math.max(...ends.map(({ top }) => top));
      return Math.max(...[...places.values()].filter(({ top }) => top >= first && top <= last).map(({ right }) => right)) + BACK_DISTANCE + backs.indexOf(line) * BACK_GAP;
    };
    return drawing.lines.map((line): Edge => ({
      id: line.id, source: line.from, target: line.to, markerEnd: { type: MarkerType.ArrowClosed }, style: line.maybe ? { strokeDasharray: "4 4" } : undefined,
      ...(line.back ? { type: BACK, sourceHandle: BACK, targetHandle: BACK, data: { side: sideOf(line) } } : { type: "smoothstep" }),
    }));
  }, [drawing, moved]);
  return (
    <ReactFlow proOptions={NO_WATERMARK} style={PAGE_COLORS} className="[--xy-background-color:transparent]" nodes={nodes} edges={edges} nodeTypes={NODE_TYPES} edgeTypes={EDGE_TYPES} minZoom={0.2}
      onInit={instance => { flow.current = instance; void fit(); }} onMoveStart={event => { if (event) touched.current = true; }}
      onNodesChange={onNodesChange} nodesConnectable={false} nodesFocusable={false} edgesFocusable={false} elementsSelectable={false} onPaneClick={() => onPick(null)}>
      <WidthReader onWidth={setWidth} />
      <Background />
      <Controls showInteractive={false} />
    </ReactFlow>
  );
}

/** React Flow measures its room itself, after the page has changed it. */
function WidthReader({ onWidth }: { onWidth: (width: number) => void }) {
  const width = useViewportStore(({ width }) => width);
  useEffect(() => onWidth(width), [width, onWidth]);
  return null;
}

/** Out of the right side of a node and into that of an earlier one. */
function BackLine({ sourceX, sourceY, targetX, targetY, markerEnd, style, data }: EdgeProps) {
  const { side } = data as { side: number }, corner = Math.min(BACK_CORNER, Math.abs(targetY - sourceY) / 2), turn = targetY < sourceY ? -corner : corner;
  return <BaseEdge markerEnd={markerEnd} style={style} path={`M${sourceX} ${sourceY}H${side - corner}Q${side} ${sourceY} ${side} ${sourceY + turn}V${targetY - turn}Q${side} ${targetY} ${side - corner} ${targetY}H${targetX}`} />;
}
/** One below the other, so that a node can lead back to itself. After the other handles: a line that names none takes the first. */
const BackHandles = ({ out = "70%" }: { out?: string }) => <><Handle id={BACK} type="target" position={Position.Right} className="invisible" style={{ top: "30%" }} /><Handle id={BACK} type="source" position={Position.Right} className="invisible" style={{ top: out }} /></>;

/** A node with the work of its agents and, while it waits for a person, its question. */
function StepNode({ data }: NodeProps) {
  const { name, status, times, last, question, picked, onPick } = data as unknown as StepData;
  return (
    <>
      <Handle type="target" position={Position.Top} className="invisible" />
      <div className={"w-full overflow-hidden rounded-lg border bg-card text-sm shadow-xs " + (status ? BORDERS[status] : "")}>
        <Open item={last} picked={picked} onPick={onPick} label={status ? `${name}, ${STATUS_TEXT[status]}` : name} className="flex h-[42px] w-full items-center gap-2 px-2.5 font-medium">
          <KindIcon kind="node" />
          <span className="min-w-0 flex-1 truncate">{name}</span>
          {times > 1 && <span className="shrink-0 rounded-sm bg-muted px-1.5 py-0.5 text-xs font-normal tabular-nums">ran {times} times</span>}
          {status && <StatusIcon status={status} />}
        </Open>
        {last?.children.map(agent => <AgentWork key={agent.id} agent={agent} picked={picked} onPick={onPick} />)}
        {question && <div className="nodrag nopan nowheel max-h-96 cursor-auto overflow-y-auto border-t">{question}</div>}
      </div>
      <Handle type="source" position={Position.Bottom} className="invisible" />
      <BackHandles />
    </>
  );
}

/** The agent, and its model and tool calls one after the other. */
function AgentWork({ agent, picked, onPick }: { agent: TraceItem; picked: string | null; onPick: (id: string) => void }) {
  const hidden = Math.max(agent.children.length - MAX_CALLS, 0);
  return (
    <div role="group" aria-label={`Agent ${agent.name}`} className="flex flex-col gap-1 border-t p-1.5 text-xs">
      <Open item={agent} picked={picked} onPick={onPick} label={`Agent ${agent.name}, ${agent.status}`} className="flex w-full items-center gap-2 rounded-md p-1">
        <KindIcon kind="agent" />
        <span className="min-w-0 flex-1 truncate font-medium">{agent.name}</span>
        {agent.tokens !== null && <span title="Tokens" className="text-muted-foreground tabular-nums">{tokens(agent.tokens)}</span>}
        {agent.durationMs !== null && <span className="text-muted-foreground tabular-nums">{duration(agent.durationMs)}</span>}
        {(agent.status === "running" || isBad(agent.status)) && <StatusIcon status={agent.status} />}
      </Open>
      {agent.children.length > 0 && (
        <ol className="flex flex-wrap items-center gap-y-0.5 pl-7 text-muted-foreground">
          {hidden > 0 && <li>{hidden} before</li>}
          {agent.children.slice(hidden).map((call, index) => (
            <li key={call.id} className="flex min-w-0 max-w-full items-center">
              {(index > 0 || hidden > 0) && <ArrowRightIcon aria-hidden className="mx-0.5 size-3 shrink-0" />}
              <Open item={call} picked={picked} onPick={onPick} label={`${call.name}, ${call.status}`} className={"min-w-0 truncate rounded px-1 py-0.5 font-mono " + (isBad(call.status) ? "text-destructive" : call.source.kind === "model" ? "text-kind-model" : "text-kind-tool")}>{call.name}</Open>
            </li>
          ))}
        </ol>
      )}
    </div>
  );
}

/** Opens a step beside the drawing. A node that has not run has nothing to open. */
function Open({ item, picked, onPick, label, className, children }: { item: TraceItem | null; picked: string | null; onPick: (id: string) => void; label: string; className: string; children: React.ReactNode }) {
  const current = item !== null && item.id === picked;
  return <button type="button" aria-label={label} aria-pressed={current} onClick={() => { if (item) onPick(item.id); }} className={`cursor-pointer text-left outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:ring-inset ${current ? "bg-muted " : ""}${className}`}>{children}</button>;
}

/** The start, the end, a point where the code chooses the way, or one where a node waits for several others. */
function DotNode({ data }: NodeProps) {
  const { kind } = data as DotData;
  return (
    <div className="flex size-full items-center justify-center text-sm text-muted-foreground">
      <Handle type="target" position={Position.Top} className="invisible" />
      {kind === "route" ? <span title="The code chooses the way" className="relative flex size-full items-center justify-center"><span aria-hidden className="absolute inset-[15%] rotate-45 rounded-[3px] border border-muted-foreground bg-background" /><SplitIcon aria-hidden className="relative size-3.5 rotate-180" /></span> : kind === "join" ? <span title="Waits for all of them" className="size-2.5 rounded-full border border-muted-foreground bg-background" /> : <span className="flex size-full items-center justify-center rounded-full border bg-background">{kind}</span>}
      <Handle type="source" position={Position.Bottom} className="invisible" />
      <BackHandles out={kind === "route" ? "50%" : undefined} />
    </div>
  );
}
