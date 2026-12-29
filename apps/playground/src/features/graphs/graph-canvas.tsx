import { useCallback, useMemo, useState } from "react";
import { Background, Controls, Handle, MarkerType, Position, ReactFlow, type Edge, type Node, type NodeChangeset, type NodeProps, type XYPosition } from "@xyflow/react";
import "@xyflow/react/dist/base.css";
import type { GraphInfo } from "@beavory/client";
import { CircleCheckIcon, CircleXIcon, ClockIcon } from "lucide-react";
import { Spinner } from "@/components/ui/spinner";
import { DOT_SIZE, drawGraph, NODE_HEIGHT, NODE_WIDTH } from "@/lib/graph-layout";
import type { NodeProgress, NodeStatus } from "@/lib/graph-progress";

const STATUS_TEXT: Readonly<Record<NodeStatus, string>> = { running: "running", done: "done", waiting: "waiting for a person", failed: "failed" };
const NODE_TYPES = { step: StepNode, dot: DotNode };
const FIT = { padding: "8%", maxZoom: 1 } as const;
/** React Flow would follow the device, whatever theme was chosen. */
const PAGE_COLORS = { colorScheme: "inherit" };
const NO_WATERMARK = { hideAttribution: true };

type StepData = { name: string; status: NodeStatus | null; picked: boolean; onPick: (name: string) => void };
type DotData = { kind: "start" | "end" | "join" };

export function GraphCanvas({ graph, nodes: progress, picked, onPick }: { graph: Pick<GraphInfo, "nodes" | "mermaid">; nodes: ReadonlyMap<string, NodeProgress>; picked: string | null; onPick: (name: string | null) => void }) {
  // As text: a graph that was read again is another object.
  const drawing = useMemo(() => drawGraph(graph), [graph.mermaid]);
  /** Where the user dragged a node to. */
  const [moved, setMoved] = useState<Readonly<Record<string, XYPosition>>>({});
  const onNodesChange = useCallback((changes: NodeChangeset) => {
    const places = drawing.points.flatMap(({ id }) => changes.getForNode(id)).flatMap(change => change.type === "position" && change.position ? [[change.id, change.position] as const] : []);
    if (places.length) setMoved(now => ({ ...now, ...Object.fromEntries(places) }));
  }, [drawing]);
  const nodes = useMemo(() => drawing.points.map(({ id, kind, name, x, y }): Node => ({
    id, position: moved[id] ?? { x, y }, ...(kind === "node" ? { type: "step", data: { name, status: progress.get(name)?.status ?? null, picked: name === picked, onPick }, width: NODE_WIDTH, height: NODE_HEIGHT } : { type: "dot", data: { kind }, width: DOT_SIZE, height: DOT_SIZE }),
  })), [drawing, moved, progress, picked, onPick]);
  const edges = useMemo(() => drawing.lines.map(({ id, from, to, maybe }): Edge => ({
    id, source: from, target: to, type: "smoothstep", markerEnd: { type: MarkerType.ArrowClosed }, style: maybe ? { strokeDasharray: "4 4" } : undefined,
  })), [drawing]);
  return (
    <ReactFlow proOptions={NO_WATERMARK} style={PAGE_COLORS} className="[--xy-background-color:transparent]" nodes={nodes} edges={edges} nodeTypes={NODE_TYPES} fitView fitViewOptions={FIT} minZoom={0.2}
      onNodesChange={onNodesChange} nodesConnectable={false} nodesFocusable={false} edgesFocusable={false} elementsSelectable={false} onPaneClick={() => onPick(null)}>
      <Background />
      <Controls showInteractive={false} />
    </ReactFlow>
  );
}

function StepNode({ data }: NodeProps) {
  const { name, status, picked, onPick } = data as StepData;
  return (
    <>
      <Handle type="target" position={Position.Left} className="invisible" />
      <button type="button" aria-label={status ? `${name}, ${STATUS_TEXT[status]}` : name} aria-pressed={picked} onClick={() => onPick(name)}
        className={"flex size-full cursor-pointer items-center gap-2 rounded-md border bg-background px-3 text-left text-sm outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring/50 "
          + (picked ? "border-foreground " : status === "failed" ? "border-destructive " : status ? "border-muted-foreground " : "")}>
        <span className="min-w-0 flex-1 truncate">{name}</span>
        {status === "running" ? <Spinner className="size-3.5" /> : status === "done" ? <CircleCheckIcon className="size-3.5 shrink-0" /> : status === "waiting" ? <ClockIcon className="size-3.5 shrink-0" /> : status === "failed" && <CircleXIcon className="size-3.5 shrink-0 text-destructive" />}
      </button>
      <Handle type="source" position={Position.Right} className="invisible" />
    </>
  );
}
/** The start, the end, or the point where a node waits for several others. */
function DotNode({ data }: NodeProps) {
  const { kind } = data as DotData;
  return (
    <div className="flex size-full items-center justify-center text-[10px] text-muted-foreground">
      <Handle type="target" position={Position.Left} className="invisible" />
      {kind === "join" ? <span title="Waits for all of them" className="size-2.5 rounded-full border border-muted-foreground bg-background" /> : <span className="flex size-full items-center justify-center rounded-full border bg-background">{kind}</span>}
      <Handle type="source" position={Position.Right} className="invisible" />
    </div>
  );
}
