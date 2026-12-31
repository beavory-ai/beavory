import { Button } from "@/components/ui/button";
import type { Route } from "@/lib/route";
import type { TraceItem } from "@/lib/trace-tree";

/** For an agent of a graph node that keeps its own runs: the graph has only a link to them. */
export function OwnRuns({ item: { source }, show }: { item: TraceItem; show: (route: Route) => void }) {
  if (source.kind !== "agent" || !source.run.graph?.stored) return null;
  const { agentId, threadId } = source.run.stream;
  return <div className="flex flex-col items-start gap-2 rounded-md border p-3"><p className="text-muted-foreground">This agent stores its own runs. Its calls and messages are in its chat.</p><Button variant="outline" size="sm" onClick={() => show({ page: "agents", agentId, threadId })}>Open the chat</Button></div>;
}
